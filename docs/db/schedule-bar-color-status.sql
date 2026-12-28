-- 工程バーの色（schedule_items.bar_color）の状況確認（読み取り専用・何も変更しない）
-- 本番の SQL Editor で、適用前・適用後に 1 回ずつ実行できる。結果は 1 つの表（section / item / detail）。
-- 接続情報・秘密情報・業務データは出力しない（件数と定義だけ）。
-- 隔離ローカル PostgreSQL で、READ ONLY トランザクションのまま最後まで実行できることを確かめている（npm run test:db）。

SELECT '1 history' AS section, '20261228000001' AS item,
       CASE WHEN EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261228000001')
            THEN 'recorded=true' ELSE 'recorded=false' END AS detail
UNION ALL
SELECT '1 history', 'latest', coalesce((SELECT max(version) FROM supabase_migrations.schema_migrations), '(none)')
UNION ALL
SELECT '2 column', 'schedule_items.bar_color',
       coalesce((SELECT data_type || ' | nullable=' || is_nullable FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'schedule_items' AND column_name = 'bar_color'), 'missing')
UNION ALL
SELECT '3 constraint', 'schedule_items_bar_color_format',
       coalesce((SELECT pg_get_constraintdef(oid) || ' | validated=' || convalidated FROM pg_constraint
                 WHERE connamespace = 'public'::regnamespace AND conname = 'schedule_items_bar_color_format'), 'missing')
UNION ALL
SELECT '4 rls', 'schedule_items',
       (SELECT 'enabled=' || relrowsecurity || ' | policies=' || (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'schedule_items')
        FROM pg_class WHERE oid = 'public.schedule_items'::regclass)
UNION ALL
SELECT '5 rows', 'schedule_items', (SELECT count(*)::text FROM public.schedule_items)
UNION ALL
SELECT '6 locks', 'waiting on schedule_items',
       (SELECT count(*)::text FROM pg_locks WHERE relation = 'public.schedule_items'::regclass AND NOT granted);
