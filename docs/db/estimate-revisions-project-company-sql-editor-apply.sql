-- =====================================================================
-- 見積履歴（estimate_revisions）の案件・会社の一致（KI-002 PR-5）の本番適用スクリプト（Supabase SQL Editor 専用・手動実行）
--
-- ・supabase db push / supabase migration up では使わない（CLI は migration ファイルを直接使い、履歴も CLI が記録する）。
-- ・人間の承認後に、先に docs/db/estimate-revisions-project-company-precheck.sql を実行して確かめてから、このファイルの全文を
--   SQL Editor に貼り付けて 1 回だけ実行する。
-- ・全体を 1 つのトランザクションで実行する。途中のどこで失敗しても、制約・NOT NULL・migration 履歴のどれも残らない
--   （エラーが出たら、続けて `ROLLBACK;` だけを実行してから状況を確認する）。
-- ・二重適用の防止: 履歴（supabase_migrations.schema_migrations）に 20261219000001 があれば止まる。
--   履歴が無いのに複合外部キーだけある（想定外の状態）ときも止まる（手で直さず、状況を確認する）。
-- ・行うのは estimate_revisions への複合外部キー 1 つ・project_id / company_id の NOT NULL・履歴の登録だけ。
--   RLS ポリシー・権限・既存の制約・トリガー・業務データは変えない（変わっていないことをこの中で照合する）。
-- ・制約の追加中は estimate_revisions（と projects の参照確認）の書き込みが止まる（コミットまで。行数が少ないため数秒以内）。
--   ロック待ちは lock_timeout = 5s で打ち切って全体を取り消す（55P03 が出たら時間をおいて再実行する）。
-- ・「-- >>> MIGRATION BODY」から「-- <<< MIGRATION BODY」までは
--   supabase/migrations/20261219000001_enforce_estimate_revisions_project_company_match.sql と 1 文字も違わない
--   （npm run test:db で照合している）。
-- 手順の全体: docs/db/estimate-revisions-project-company-match.md
-- =====================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- ── 0. 適用前のガード（どれかに当てはまれば何もせずに止まる） ──
DO $guard$
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NULL THEN
    RAISE EXCEPTION 'estimate-revisions-project-company apply aborted: supabase_migrations.schema_migrations not found';
  END IF;
  IF EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261219000001') THEN
    RAISE EXCEPTION 'estimate-revisions-project-company apply aborted: version 20261219000001 is already recorded';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261013000002') THEN
    RAISE EXCEPTION 'estimate-revisions-project-company apply aborted: version 20261013000002 is not recorded (apply it first)';
  END IF;
  -- 履歴なしで制約だけある（想定外の状態）なら触らない
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE connamespace = 'public'::regnamespace
             AND conname = 'estimate_revisions_project_company_fkey') THEN
    RAISE EXCEPTION 'estimate-revisions-project-company apply aborted: constraint already exists (history is missing)';
  END IF;
  -- 適用後に RLS ポリシー・テーブル権限・既存の制約・トリガー・見積履歴が変わっていないことを確かめるため、適用前の状態を記録する
  PERFORM set_config('erpc.policies', (
    SELECT coalesce(md5(string_agg(format('%s|%s|%s|%s|%s|%s', tablename, policyname, cmd, roles, qual, with_check), ';'
                                   ORDER BY tablename, policyname)), '')
    FROM pg_policies WHERE schemaname = 'public'
  ), true);
  PERFORM set_config('erpc.grants', (
    SELECT coalesce(md5(string_agg(format('%s|%s|%s', table_name, grantee, privilege_type), ';'
                                   ORDER BY table_name, grantee, privilege_type)), '')
    FROM information_schema.role_table_grants WHERE table_schema = 'public'
  ), true);
  PERFORM set_config('erpc.constraints', (
    SELECT coalesce(md5(string_agg(format('%s|%s|%s|%s', conrelid::regclass, conname, convalidated, pg_get_constraintdef(oid)), ';'
                                   ORDER BY conrelid::regclass::text, conname)), '')
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace
  ), true);
  PERFORM set_config('erpc.triggers', (
    SELECT coalesce(md5(string_agg(format('%s|%s|%s', tgrelid::regclass, tgname, tgenabled), ';'
                                   ORDER BY tgrelid::regclass::text, tgname)), '')
    FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN (to_regclass('public.estimate_revisions'), to_regclass('public.projects'))
  ), true);
  PERFORM set_config('erpc.rows', (
    SELECT coalesce(md5(string_agg(r::text, ';' ORDER BY r.id)), '') FROM public.estimate_revisions r
  ), true);
END
$guard$;

-- ── 1. migration 本体 ──
-- >>> MIGRATION BODY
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
-- <<< MIGRATION BODY

-- ── 2. 検証（ここで失敗すれば全体が取り消される） ──
DO $verify$
DECLARE
  v_text text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO v_text FROM pg_constraint
   WHERE conrelid = 'public.estimate_revisions'::regclass AND conname = 'estimate_revisions_project_company_fkey' AND convalidated;
  IF v_text IS DISTINCT FROM 'FOREIGN KEY (project_id, company_id) REFERENCES projects(id, company_id) ON DELETE CASCADE' THEN
    RAISE EXCEPTION 'estimate-revisions-project-company verify failed: unexpected constraint (%)', v_text;
  END IF;
  SELECT string_agg(format('%s=%s', column_name, is_nullable), ',' ORDER BY column_name) INTO v_text
    FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'estimate_revisions' AND column_name IN ('project_id', 'company_id');
  IF v_text IS DISTINCT FROM 'company_id=NO,project_id=NO' THEN
    RAISE EXCEPTION 'estimate-revisions-project-company verify failed: unexpected nullability (%)', v_text;
  END IF;
  -- 既存の制約は変わっていない。増えたのは上の 1 つだけ
  SELECT coalesce(md5(string_agg(format('%s|%s|%s|%s', conrelid::regclass, conname, convalidated, pg_get_constraintdef(oid)), ';'
                                   ORDER BY conrelid::regclass::text, conname)), '')
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conname <> 'estimate_revisions_project_company_fkey' INTO v_text;
  IF v_text IS DISTINCT FROM current_setting('erpc.constraints', true) THEN
    RAISE EXCEPTION 'estimate-revisions-project-company verify failed: existing constraints changed';
  END IF;
  SELECT coalesce(md5(string_agg(format('%s|%s|%s|%s|%s|%s', tablename, policyname, cmd, roles, qual, with_check), ';'
                                   ORDER BY tablename, policyname)), '')
    FROM pg_policies WHERE schemaname = 'public' INTO v_text;
  IF v_text IS DISTINCT FROM current_setting('erpc.policies', true) THEN
    RAISE EXCEPTION 'estimate-revisions-project-company verify failed: RLS policies changed';
  END IF;
  SELECT coalesce(md5(string_agg(format('%s|%s|%s', table_name, grantee, privilege_type), ';'
                                   ORDER BY table_name, grantee, privilege_type)), '')
    FROM information_schema.role_table_grants WHERE table_schema = 'public' INTO v_text;
  IF v_text IS DISTINCT FROM current_setting('erpc.grants', true) THEN
    RAISE EXCEPTION 'estimate-revisions-project-company verify failed: table privileges changed';
  END IF;
  SELECT coalesce(md5(string_agg(format('%s|%s|%s', tgrelid::regclass, tgname, tgenabled), ';'
                                   ORDER BY tgrelid::regclass::text, tgname)), '')
    FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN (to_regclass('public.estimate_revisions'), to_regclass('public.projects')) INTO v_text;
  IF v_text IS DISTINCT FROM current_setting('erpc.triggers', true) THEN
    RAISE EXCEPTION 'estimate-revisions-project-company verify failed: triggers changed';
  END IF;
  -- 見積履歴の業務データは変えていない（全行の内容が同じ）
  SELECT coalesce(md5(string_agg(r::text, ';' ORDER BY r.id)), '') FROM public.estimate_revisions r INTO v_text;
  IF v_text IS DISTINCT FROM current_setting('erpc.rows', true) THEN
    RAISE EXCEPTION 'estimate-revisions-project-company verify failed: estimate_revisions rows changed';
  END IF;
END
$verify$;

-- ── 3. migration 履歴の登録（ここまで成功した場合だけ到達する。CLI が同じ migration を二度流さないように） ──
DO $history$
BEGIN
  INSERT INTO supabase_migrations.schema_migrations (version) VALUES ('20261219000001');
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'supabase_migrations' AND table_name = 'schema_migrations' AND column_name = 'name'
  ) THEN
    EXECUTE 'UPDATE supabase_migrations.schema_migrations SET name = $1 WHERE version = $2'
      USING 'enforce_estimate_revisions_project_company_match', '20261219000001';
  END IF;
END
$history$;

-- PostgREST のスキーマ情報を読み直させる（列の NOT NULL・外部キーの変更。通知はコミット時に送られる）
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ── 4. 最終照合（読み取りのみ。期待値: history_rows = 1, fkey_rows = 1, not_null_columns = 2, mismatched = 0） ──
SELECT
  (SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version = '20261219000001') AS history_rows,
  (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.estimate_revisions'::regclass
    AND conname = 'estimate_revisions_project_company_fkey' AND convalidated) AS fkey_rows,
  (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'estimate_revisions'
    AND column_name IN ('project_id', 'company_id') AND is_nullable = 'NO') AS not_null_columns,
  (SELECT count(*) FROM public.estimate_revisions r JOIN public.projects p ON p.id = r.project_id
    WHERE p.company_id IS DISTINCT FROM r.company_id) AS mismatched;
