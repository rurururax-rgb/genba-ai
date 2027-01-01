-- ============================================================
-- KI-002 PR-5: 見積履歴（estimate_revisions）の「案件」と「会社」の一致を DB で保証する
--
-- 抜け道（20261014000001 で 12 テーブルに塞いだものと同じ形）:
--   estimate_revisions の RLS は行の company_id が自社かどうかしか見ない。project_id の外部キー確認は RLS を
--   通らないため、PostgREST（/rest/v1/estimate_revisions）や service_role から
--   company_id = 自社・project_id = 他社の案件 という行を INSERT / UPDATE できる（検証 DB で実ユーザーにより再現）。
--   他社の行は見えないが、UNIQUE (project_id, rev_number) があるため、他社の案件の版番号を先に埋めて
--   その会社の見積履歴の保存を失敗させられる。アプリの API（/api/estimate-revisions）は書き込み前に案件の会社を
--   確かめるため、API を通る書き込みは影響を受けない。
--
-- 修正（最小限）:
--   1. 複合外部キー (project_id, company_id) → projects (id, company_id)（20261013000002 で作った一意制約を参照）。
--      ON DELETE は既存の project_id の外部キーと同じ CASCADE（案件を消すと見積履歴も消える。変えない）。
--   2. project_id・company_id を NOT NULL にする。
--      複合外部キー（MATCH SIMPLE）はどちらかが NULL だと一致を確かめないため、NULL で素通りさせない。
--      アプリは常に両方を入れて INSERT する（更新・削除の経路は無い）。案件のない見積履歴は意味を持たない。
--      他テーブル（20261014000001）は project_id が NULL の行を正当に持つため CHECK にしたが、
--      見積履歴にはそうした行が無いため NOT NULL で両方を塞ぐ。
--
--   既存の単独の外部キー（project_id → projects ON DELETE CASCADE、company_id → companies）・
--   UNIQUE (project_id, rev_number)・RLS ポリシー・テーブル権限・列・トリガーは変えない。
--
-- estimate_revisions は本番で直接作られ、リポジトリの migration に CREATE TABLE が無い
-- （docs/db/estimate-revisions-project-company-match.md）。この migration は表を作らない。表が無ければ止まる。
--
-- 安全方針:
--   - 既存データの UPDATE / DELETE / TRUNCATE なし。食い違いの自動補正もしない。
--   - 次のどれかに当てはまれば、何も変えずに止まる（1 つのメッセージにまとめて出す）:
--       参照先の一意制約 (id, company_id) が無い（20261013000002 が未適用）／表が無い／列が無い・型が uuid でない／
--       既存の project_id の外部キーが無い・ON DELETE が CASCADE でない／
--       同じ名前の制約が想定と違う定義で既にある／
--       会社が食い違う行・参照先の案件が無い行・project_id か company_id が NULL の行が 1 件でもある
--   - 外部キーは NOT VALID で追加してから VALIDATE する（同じトランザクション内。途中で失敗すれば何も残らない）
--   - 再適用できる（定義が一致する制約が既にあれば作らない。NOT NULL は既にあれば何もしない）
--   - ロック待ちは lock_timeout で打ち切る（取り消して時間をおいて再実行する）
--
-- 影響:
--   - 見積履歴がある案件では、projects.company_id を変更できなくなる（アプリに変更する経路は無い）
-- ============================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- ── 事前確認 ──
DO $$
DECLARE
  problems   text[] := '{}';
  v_type     text;
  v_dels     text[];
  v_mismatch bigint;
  v_orphan   bigint;
  v_nullpj   bigint;
  v_nullco   bigint;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    WHERE c.conrelid = 'public.projects'::regclass AND c.contype IN ('u', 'p')
      AND (SELECT array_agg(a.attname::text ORDER BY a.attname)
           FROM unnest(c.conkey) k(n) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n)
          = ARRAY['company_id', 'id']
  ) THEN
    RAISE EXCEPTION 'estimate-revisions-project-company precondition failed: projects has no UNIQUE (id, company_id) (apply 20261013000002 first)';
  END IF;

  IF to_regclass('public.estimate_revisions') IS NULL THEN
    RAISE EXCEPTION 'estimate-revisions-project-company precondition failed: table public.estimate_revisions does not exist (it is created outside the repository migrations; see docs/db/estimate-revisions-project-company-match.md)';
  END IF;

  -- 列と型
  SELECT string_agg(format('%s=%s', c.column_name, c.data_type), ',' ORDER BY c.column_name) INTO v_type
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'estimate_revisions' AND c.column_name IN ('project_id', 'company_id');
  IF v_type IS DISTINCT FROM 'company_id=uuid,project_id=uuid' THEN
    problems := problems || format('unexpected columns (%s)', coalesce(v_type, 'none'));
  END IF;

  -- 既存の project_id → projects(id) の外部キーは ON DELETE CASCADE であること
  SELECT array_agg(DISTINCT c.confdeltype::text) INTO v_dels
  FROM pg_constraint c
  WHERE c.conrelid = 'public.estimate_revisions'::regclass AND c.contype = 'f'
    AND c.confrelid = 'public.projects'::regclass
    AND (SELECT array_agg(a.attname::text) FROM unnest(c.conkey) k(n)
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n) = ARRAY['project_id'];
  IF v_dels IS DISTINCT FROM ARRAY['c'] THEN
    problems := problems || format('existing project_id fkey on delete is %s (expected c)', coalesce(v_dels::text, 'missing'));
  END IF;

  -- 同じ名前の制約が既にあるなら、定義が想定どおりであること（名前だけで判断しない）
  IF EXISTS (
    SELECT 1 FROM pg_constraint c
    WHERE c.conrelid = 'public.estimate_revisions'::regclass AND c.conname = 'estimate_revisions_project_company_fkey'
      AND NOT (
        c.contype = 'f' AND c.confrelid = 'public.projects'::regclass
        AND c.confdeltype = 'c' AND c.confupdtype = 'a' AND c.confmatchtype = 's'
        AND (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(c.conkey) WITH ORDINALITY k(n, ord)
             JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n) = ARRAY['project_id', 'company_id']
        AND (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(c.confkey) WITH ORDINALITY k(n, ord)
             JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n) = ARRAY['id', 'company_id']
      )
  ) THEN
    problems := problems || 'constraint estimate_revisions_project_company_fkey exists with a different definition';
  END IF;

  -- 既存データ（会社の食い違い・参照先の案件が無い・NULL）
  IF v_type = 'company_id=uuid,project_id=uuid' THEN
    SELECT count(*) FILTER (WHERE r.project_id IS NOT NULL AND r.company_id IS NOT NULL AND p.id IS NOT NULL
                              AND p.company_id IS DISTINCT FROM r.company_id),
           count(*) FILTER (WHERE r.project_id IS NOT NULL AND p.id IS NULL),
           count(*) FILTER (WHERE r.project_id IS NULL),
           count(*) FILTER (WHERE r.company_id IS NULL)
      INTO v_mismatch, v_orphan, v_nullpj, v_nullco
    FROM public.estimate_revisions r LEFT JOIN public.projects p ON p.id = r.project_id;
    IF v_mismatch > 0 OR v_orphan > 0 OR v_nullpj > 0 OR v_nullco > 0 THEN
      problems := problems || format('mismatched=%s orphan=%s null_project=%s null_company=%s', v_mismatch, v_orphan, v_nullpj, v_nullco);
    END IF;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'estimate-revisions-project-company precondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$$;

-- ── 複合外部キー（NOT VALID で追加してから VALIDATE。定義の一致する制約が既にあれば作らない） ──
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'public.estimate_revisions'::regclass AND conname = 'estimate_revisions_project_company_fkey') THEN
    ALTER TABLE public.estimate_revisions ADD CONSTRAINT estimate_revisions_project_company_fkey
      FOREIGN KEY (project_id, company_id) REFERENCES public.projects (id, company_id) ON DELETE CASCADE NOT VALID;
  END IF;
END
$$;

ALTER TABLE public.estimate_revisions VALIDATE CONSTRAINT estimate_revisions_project_company_fkey;

COMMENT ON CONSTRAINT estimate_revisions_project_company_fkey ON public.estimate_revisions IS
  '案件は同じ会社の案件であること（RLS は company_id しか見ないため DB で保証する）';

-- ── NULL で複合外部キーを素通りさせない ──
ALTER TABLE public.estimate_revisions ALTER COLUMN project_id SET NOT NULL;
ALTER TABLE public.estimate_revisions ALTER COLUMN company_id SET NOT NULL;
