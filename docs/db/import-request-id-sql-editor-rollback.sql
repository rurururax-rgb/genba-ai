-- =====================================================================
-- 見積書 OCR 取り込みの登録 ID のロールバックスクリプト（Supabase SQL Editor 専用・手動実行）
--
-- ・人間の承認後にだけ実行する。
-- ・20261122000001 で追加した一意制約・列と、migration 履歴（20261122000001 の 1 行）だけを 1 トランザクションで削除する。
--   制約を先に消してから列を消す。明細の行は消さない（import_request_id の値だけが無くなる）。
-- ・アプリは列が無くても登録できる（登録 ID なしの従来の登録になる）ので、アプリを戻さずに実行してよい。
--   ただし、再送による二重登録の防止は効かなくなる（画面側の照合だけになる）。
-- ・途中で失敗したら何も変わらない（エラーが出たら `ROLLBACK;` だけを実行してから状況を確認する）。
-- ・履歴を消した後も supabase/migrations/20261122000001_*.sql がリポジトリに残っていると、
--   CLI からは「未適用」に見え、次の supabase db push で再適用される。再適用しないならファイルも revert する。
-- =====================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $guard$
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NULL THEN
    RAISE EXCEPTION 'import-request-id rollback aborted: supabase_migrations.schema_migrations not found';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261122000001')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'estimate_items' AND column_name = 'import_request_id')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE connamespace = 'public'::regnamespace
                     AND conname = 'estimate_items_company_import_request_key') THEN
    RAISE EXCEPTION 'import-request-id rollback aborted: nothing to roll back (no history row, no column, no constraint)';
  END IF;
END
$guard$;

-- ── 1. 一意制約の削除 ──
ALTER TABLE public.estimate_items DROP CONSTRAINT IF EXISTS estimate_items_company_import_request_key;

-- ── 2. 列の削除 ──
ALTER TABLE public.estimate_items DROP COLUMN IF EXISTS import_request_id;

-- ── 3. migration 履歴の削除（この 1 行だけ） ──
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261122000001';

NOTIFY pgrst, 'reload schema';

COMMIT;

-- ── 4. 最終照合（読み取りのみ。期待値: history_rows = 0, column_rows = 0, constraint_rows = 0） ──
SELECT
  (SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version = '20261122000001') AS history_rows,
  (SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'estimate_items' AND column_name = 'import_request_id') AS column_rows,
  (SELECT count(*) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    AND conname = 'estimate_items_company_import_request_key') AS constraint_rows;
