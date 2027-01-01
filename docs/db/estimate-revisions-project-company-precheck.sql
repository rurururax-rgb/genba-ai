-- =====================================================================
-- 見積履歴（estimate_revisions）の案件・会社の一致：適用前の確認（読み取りのみ・SQL Editor で実行）
--
-- 何も変更しない。結果をすべて確認してから docs/db/estimate-revisions-project-company-sql-editor-apply.sql に進む。
-- 期待値（適用前）:
--   ① 20261013000002 だけが記録済み（20261219000001 は未記録）
--   ② 列: company_id / project_id とも uuid・NULL 可
--   ③ 制約: pkey・project_id_fkey（ON DELETE CASCADE）・company_id_fkey・UNIQUE (project_id, rev_number) の 4 つ。
--      estimate_revisions_project_company_fkey は無い
--   ④ projects の UNIQUE (id, company_id)（projects_id_company_id_key）がある
--   ⑤ mismatched / orphan / null_project / null_company がすべて 0（0 でなければ適用は止まる。データは手で直さず相談する）
-- =====================================================================

-- ① migration 履歴
SELECT version, name FROM supabase_migrations.schema_migrations
WHERE version IN ('20261013000002', '20261219000001') ORDER BY version;

-- ② 列
SELECT column_name, data_type, is_nullable FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'estimate_revisions' AND column_name IN ('project_id', 'company_id')
ORDER BY column_name;

-- ③ estimate_revisions の制約
SELECT conname, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint
WHERE conrelid = to_regclass('public.estimate_revisions') ORDER BY conname;

-- ④ 参照先の一意制約
SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
WHERE conrelid = 'public.projects'::regclass AND conname = 'projects_id_company_id_key';

-- ⑤ 既存データ（件数だけ。行の中身は出さない）
SELECT count(*) AS total_rows,
       count(*) FILTER (WHERE r.project_id IS NOT NULL AND r.company_id IS NOT NULL AND p.id IS NOT NULL
                          AND p.company_id IS DISTINCT FROM r.company_id) AS mismatched,
       count(*) FILTER (WHERE r.project_id IS NOT NULL AND p.id IS NULL) AS orphan,
       count(*) FILTER (WHERE r.project_id IS NULL) AS null_project,
       count(*) FILTER (WHERE r.company_id IS NULL) AS null_company
FROM public.estimate_revisions r LEFT JOIN public.projects p ON p.id = r.project_id;
