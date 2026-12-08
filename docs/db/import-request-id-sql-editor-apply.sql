-- =====================================================================
-- 見積書 OCR 取り込みの登録 ID（estimate_items.import_request_id）の本番適用スクリプト（Supabase SQL Editor 専用・手動実行）
--
-- ・supabase db push / supabase migration up では使わない（CLI は migration ファイルを直接使い、履歴も CLI が記録する）。
-- ・人間の承認後に、先に docs/db/import-request-id-precheck.sql を実行して確かめてから、このファイルの全文を
--   SQL Editor に貼り付けて 1 回だけ実行する。
-- ・全体を 1 つのトランザクションで実行する。途中のどこで失敗しても、列・制約・migration 履歴のどれも残らない
--   （エラーが出たら、続けて `ROLLBACK;` だけを実行してから状況を確認する）。
-- ・二重適用の防止: 履歴（supabase_migrations.schema_migrations）に 20261122000001 があれば止まる。
--   履歴が無いのに列・制約だけある（想定外の状態）ときも止まる（手で直さず、状況を確認する）。
-- ・行うのは estimate_items への列 1 つ（NULL 許容）と UNIQUE (company_id, import_request_id) の追加・履歴の登録だけ。
--   RLS ポリシー・権限・既存の制約・トリガー・業務データは変えない（変わっていないことを適用後に照合する）。
-- ・一意制約の追加中は estimate_items の読み書きが止まる（ACCESS EXCLUSIVE。コミットまで。行数が少ないため数秒以内）。
--   ロック待ちは lock_timeout = 5s で打ち切って全体を取り消す（55P03 が出たら時間をおいて再実行する）。
-- ・「-- >>> MIGRATION BODY」から「-- <<< MIGRATION BODY」までは
--   supabase/migrations/20261122000001_add_import_request_id_to_estimate_items.sql と 1 文字も違わない
--   （npm run test:db で照合している）。
-- 手順の全体: docs/db/import-request-id.md
-- =====================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- ── 0. 適用前のガード（どれかに当てはまれば何もせずに止まる） ──
DO $guard$
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NULL THEN
    RAISE EXCEPTION 'import-request-id apply aborted: supabase_migrations.schema_migrations not found';
  END IF;
  IF EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261122000001') THEN
    RAISE EXCEPTION 'import-request-id apply aborted: version 20261122000001 is already recorded';
  END IF;
  -- 履歴なしで列・制約だけある（想定外の状態）なら触らない
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'estimate_items' AND column_name = 'import_request_id')
     OR EXISTS (SELECT 1 FROM pg_constraint WHERE connamespace = 'public'::regnamespace
                AND conname = 'estimate_items_company_import_request_key') THEN
    RAISE EXCEPTION 'import-request-id apply aborted: column or constraint already exists (history is missing)';
  END IF;
  -- 適用後に RLS ポリシー・テーブル権限・既存の制約・トリガー・行数が変わっていないことを確かめるため、適用前の状態を記録する
  PERFORM set_config('iri.policies', (
    SELECT coalesce(md5(string_agg(format('%s|%s|%s|%s|%s|%s', tablename, policyname, cmd, roles, qual, with_check), ';'
                                   ORDER BY tablename, policyname)), '')
    FROM pg_policies WHERE schemaname = 'public'
  ), true);
  PERFORM set_config('iri.grants', (
    SELECT coalesce(md5(string_agg(format('%s|%s|%s', table_name, grantee, privilege_type), ';'
                                   ORDER BY table_name, grantee, privilege_type)), '')
    FROM information_schema.role_table_grants WHERE table_schema = 'public'
  ), true);
  PERFORM set_config('iri.constraints', (
    SELECT coalesce(md5(string_agg(format('%s|%s|%s|%s', conrelid::regclass, conname, convalidated, pg_get_constraintdef(oid)), ';'
                                   ORDER BY conrelid::regclass::text, conname)), '')
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace
  ), true);
  PERFORM set_config('iri.triggers', (
    SELECT coalesce(md5(string_agg(format('%s|%s|%s', tgrelid::regclass, tgname, tgenabled), ';'
                                   ORDER BY tgrelid::regclass::text, tgname)), '')
    FROM pg_trigger WHERE NOT tgisinternal AND tgrelid = to_regclass('public.estimate_items')
  ), true);
  PERFORM set_config('iri.rows', (SELECT count(*)::text FROM public.estimate_items), true);
END
$guard$;

-- ── 1. migration 本体 ──
-- >>> MIGRATION BODY
-- ============================================================
-- estimate_items 見積書 OCR 取り込みの二重登録防止（登録 ID）
--
-- 目的:
--   見積書 OCR の明細を見積へ登録するとき、通信が途切れて応答だけが届かず、再送で二重に登録されるのを
--   DB の一意制約で防ぐ。取り込み候補 1 行ごとに画面が登録 ID（UUID）を作り、再送では同じ ID を送る。
--   登録 API（/api/estimate-items/import）は、同じ ID が登録済みならその明細を返し、もう一度は入れない。
--
-- 追加する列（NULL 許容・既存行は NULL のまま。backfill しない）:
--   import_request_id … 取り込み候補 1 行の登録 ID。手入力・過去見積から追加・LINE などは NULL
--
-- 一意制約:
--   UNIQUE (company_id, import_request_id)
--   ・PostgreSQL の UNIQUE は NULL を互いに別の値として扱う（NULLS DISTINCT）ため、
--     既存行・NULL の行どうしは衝突しない
--   ・会社ごとの一意。他社の行とは衝突せず、他社に同じ ID があるかは分からない（RLS で他社の行は見えない）
--   ・同じ ID の同時登録は、後から来た INSERT が先の INSERT の確定を待ってから 23505（unique_violation）で失敗する
--
-- RLS: estimate_items の既存ポリシー（自社データのみ）がそのまま適用される。ポリシー・関数は追加しない。
-- 既存データ: DELETE / UPDATE / TRUNCATE なし。
-- ロック: ADD COLUMN（既定値なし）は表の書き換えなし。ADD CONSTRAINT UNIQUE は一意インデックスを作る間、
--   estimate_items への書き込みを止める（行数に比例。適用前の確認 SQL で行数を確かめる）。
-- ロールバック: docs/db/import-request-id-sql-editor-rollback.sql（制約 → 列の順に削除）
-- ============================================================

ALTER TABLE estimate_items
  ADD COLUMN IF NOT EXISTS import_request_id UUID;

ALTER TABLE estimate_items
  ADD CONSTRAINT estimate_items_company_import_request_key
  UNIQUE (company_id, import_request_id);

COMMENT ON COLUMN estimate_items.import_request_id IS
  '見積書 OCR 取り込み候補 1 行の登録 ID。再送で同じ ID を送り、同じ会社で 1 行だけにする（UNIQUE (company_id, import_request_id)）。取り込み以外は NULL';
-- <<< MIGRATION BODY

-- ── 2. 検証（ここで失敗すれば全体が取り消される） ──
DO $verify$
DECLARE
  v_text text;
BEGIN
  SELECT format('%s|%s', data_type, is_nullable) INTO v_text FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'estimate_items' AND column_name = 'import_request_id';
  IF v_text IS DISTINCT FROM 'uuid|YES' THEN
    RAISE EXCEPTION 'import-request-id verify failed: unexpected column (%)', v_text;
  END IF;
  SELECT pg_get_constraintdef(oid) INTO v_text FROM pg_constraint
   WHERE connamespace = 'public'::regnamespace AND conname = 'estimate_items_company_import_request_key' AND convalidated;
  IF v_text IS DISTINCT FROM 'UNIQUE (company_id, import_request_id)' THEN
    RAISE EXCEPTION 'import-request-id verify failed: unexpected constraint (%)', v_text;
  END IF;
  -- 既存の制約は変わっていない。増えたのは上の 1 つだけ
  SELECT coalesce(md5(string_agg(format('%s|%s|%s|%s', conrelid::regclass, conname, convalidated, pg_get_constraintdef(oid)), ';'
                                   ORDER BY conrelid::regclass::text, conname)), '')
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conname <> 'estimate_items_company_import_request_key' INTO v_text;
  IF v_text IS DISTINCT FROM current_setting('iri.constraints', true) THEN
    RAISE EXCEPTION 'import-request-id verify failed: existing constraints changed';
  END IF;
  SELECT coalesce(md5(string_agg(format('%s|%s|%s|%s|%s|%s', tablename, policyname, cmd, roles, qual, with_check), ';'
                                   ORDER BY tablename, policyname)), '')
    FROM pg_policies WHERE schemaname = 'public' INTO v_text;
  IF v_text IS DISTINCT FROM current_setting('iri.policies', true) THEN
    RAISE EXCEPTION 'import-request-id verify failed: RLS policies changed';
  END IF;
  SELECT coalesce(md5(string_agg(format('%s|%s|%s', table_name, grantee, privilege_type), ';'
                                   ORDER BY table_name, grantee, privilege_type)), '')
    FROM information_schema.role_table_grants WHERE table_schema = 'public' INTO v_text;
  IF v_text IS DISTINCT FROM current_setting('iri.grants', true) THEN
    RAISE EXCEPTION 'import-request-id verify failed: table privileges changed';
  END IF;
  SELECT coalesce(md5(string_agg(format('%s|%s|%s', tgrelid::regclass, tgname, tgenabled), ';'
                                   ORDER BY tgrelid::regclass::text, tgname)), '')
    FROM pg_trigger WHERE NOT tgisinternal AND tgrelid = to_regclass('public.estimate_items') INTO v_text;
  IF v_text IS DISTINCT FROM current_setting('iri.triggers', true) THEN
    RAISE EXCEPTION 'import-request-id verify failed: triggers changed';
  END IF;
  -- 業務データは変えていない（行数が同じ・新しい列はすべて NULL）
  IF (SELECT count(*)::text FROM public.estimate_items) IS DISTINCT FROM current_setting('iri.rows', true)
     OR EXISTS (SELECT 1 FROM public.estimate_items WHERE import_request_id IS NOT NULL) THEN
    RAISE EXCEPTION 'import-request-id verify failed: estimate_items rows changed';
  END IF;
END
$verify$;

-- ── 3. migration 履歴の登録（ここまで成功した場合だけ到達する。CLI が同じ migration を二度流さないように） ──
DO $history$
BEGIN
  INSERT INTO supabase_migrations.schema_migrations (version) VALUES ('20261122000001');
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'supabase_migrations' AND table_name = 'schema_migrations' AND column_name = 'name'
  ) THEN
    EXECUTE 'UPDATE supabase_migrations.schema_migrations SET name = $1 WHERE version = $2'
      USING 'add_import_request_id_to_estimate_items', '20261122000001';
  END IF;
END
$history$;

-- PostgREST に新しい列を読み込ませる（読み込むまで、登録 API は登録 ID なしの従来の登録になる。通知はコミット時に送られる）
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ── 4. 最終照合（読み取りのみ。期待値: history_rows = 1, column_rows = 1, constraint_rows = 1, with_request_id = 0） ──
SELECT
  (SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version = '20261122000001') AS history_rows,
  (SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'estimate_items' AND column_name = 'import_request_id') AS column_rows,
  (SELECT count(*) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    AND conname = 'estimate_items_company_import_request_key' AND convalidated) AS constraint_rows,
  (SELECT count(*) FROM public.estimate_items WHERE import_request_id IS NOT NULL) AS with_request_id;
