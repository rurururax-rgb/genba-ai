-- =====================================================================
-- 見積履歴（estimate_revisions）の案件・会社の一致：適用後の確認（読み取りのみ・SQL Editor で実行）
-- 期待値:
--   ① 20261219000001 が記録済み
--   ② estimate_revisions_project_company_fkey が検証済み（convalidated = true）で
--      FOREIGN KEY (project_id, company_id) REFERENCES projects(id, company_id) ON DELETE CASCADE
--   ③ company_id / project_id とも NOT NULL（is_nullable = NO）
--   ④ 既存の 4 制約（pkey・project_id_fkey・company_id_fkey・UNIQUE (project_id, rev_number)）は残っている
--   ⑤ 食い違う行は 0（行数は適用前と同じ）
-- =====================================================================

-- ① 履歴
SELECT version, name FROM supabase_migrations.schema_migrations WHERE version = '20261219000001';

-- ② ④ 制約
SELECT conname, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint
WHERE conrelid = 'public.estimate_revisions'::regclass ORDER BY conname;

-- ③ 列
SELECT column_name, is_nullable FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'estimate_revisions' AND column_name IN ('project_id', 'company_id')
ORDER BY column_name;

-- ⑤ データ
SELECT count(*) AS total_rows,
       count(*) FILTER (WHERE p.company_id IS DISTINCT FROM r.company_id) AS mismatched
FROM public.estimate_revisions r LEFT JOIN public.projects p ON p.id = r.project_id;
