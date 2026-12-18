-- =====================================================================
-- 見積履歴（estimate_revisions）の案件・会社の一致（KI-002 PR-5）のロールバック（Supabase SQL Editor 専用・手動実行）
--
-- ・適用（docs/db/estimate-revisions-project-company-sql-editor-apply.sql）を取り消す必要があるときだけ、人間の承認後に実行する。
-- ・1 つのトランザクションで、複合外部キー → NOT NULL → 履歴の 1 行の順に戻す。見積履歴・案件の業務データは変えない。
--   NOT NULL を外すと、適用前と同じく NULL を許す（適用前の本番の定義）。
-- ・取り消すものが何も無ければ（履歴も制約も無い）止まる。
-- =====================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261219000001')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE connamespace = 'public'::regnamespace
                     AND conname = 'estimate_revisions_project_company_fkey') THEN
    RAISE EXCEPTION 'estimate-revisions-project-company rollback aborted: nothing to roll back (no history row, no constraint)';
  END IF;
END
$guard$;

ALTER TABLE public.estimate_revisions DROP CONSTRAINT IF EXISTS estimate_revisions_project_company_fkey;
ALTER TABLE public.estimate_revisions ALTER COLUMN project_id DROP NOT NULL;
ALTER TABLE public.estimate_revisions ALTER COLUMN company_id DROP NOT NULL;
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261219000001';

NOTIFY pgrst, 'reload schema';

COMMIT;

-- 期待値: history_rows = 0, fkey_rows = 0, nullable_columns = 2
SELECT
  (SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version = '20261219000001') AS history_rows,
  (SELECT count(*) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    AND conname = 'estimate_revisions_project_company_fkey') AS fkey_rows,
  (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'estimate_revisions'
    AND column_name IN ('project_id', 'company_id') AND is_nullable = 'YES') AS nullable_columns;
