-- 見積書 OCR 登録 ID（PR #68）の本番適用前の状況確認（読み取り専用・何も変更しない）
-- 人間の許可を得てから、本番の SQL Editor で 1 回実行する。結果は 1 つの表（section / item / detail）。
-- 接続情報・秘密情報・業務データは出力しない（件数と定義だけ）。
-- 対象: migration 履歴とリポジトリの差（supabase db push が何を流すか）・PR #65 の 2 件・PR #68・ロックの状況。
-- 隔離ローカル PostgreSQL で、READ ONLY トランザクションのまま最後まで実行できることを確かめている（npm run test:db）。

WITH repo(version) AS (VALUES ('20260705000001'),('20260705000002'),('20260711000001'),('20260711000002'),('20260711000003'),('20260711000004'),('20260711000005'),('20260711000006'),('20260711000007'),('20260716'),('20260719'),('20260815000000'),('20260816000001'),('20260823000001'),('20260827000001'),('20260827000002'),('20260912000001'),('20260912000002'),('20260912000003'),('20260912000004'),('20260912000005'),('20260913000001'),('20260913000002'),('20260913000003'),('20260913000004'),('20260927000001'),('20260928000001'),('20261010000001'),('20261010000002'),('20261011000001'),('20261012000001'),('20261013000001'),('20261013000002'),('20261014000001'),('20261015000001'),('20261016000001'),('20261121000001'),('20261121000002'),('20261122000001'),('20261219000001')),
hist AS (SELECT version FROM supabase_migrations.schema_migrations)
-- 1. リポジトリの migration ごとの履歴の有無（recorded=false のものが supabase db push の対象になりうる）
SELECT '1 repo_migration' AS section, r.version AS item,
       CASE WHEN h.version IS NULL THEN 'recorded=false' ELSE 'recorded=true' END AS detail
FROM repo r LEFT JOIN hist h ON h.version = r.version
UNION ALL
-- 2. 履歴にあるがリポジトリに無い version（あれば db push は止まり、migration repair を求められる）
SELECT '2 history_only', h.version, 'not in repository'
FROM hist h WHERE NOT EXISTS (SELECT 1 FROM repo r WHERE r.version = h.version)
UNION ALL
SELECT '2 history_summary', 'rows / latest', count(*)::text || ' / ' || coalesce(max(version), '(none)') FROM hist
UNION ALL
-- 3. 履歴テーブルの列（適用スクリプトは version だけを必須とし、name は列があれば埋める）
SELECT '3 history_columns', column_name, data_type || ' | nullable=' || is_nullable || ' | default=' || coalesce(column_default, '(none)')
FROM information_schema.columns WHERE table_schema = 'supabase_migrations' AND table_name = 'schema_migrations'
UNION ALL
-- 4. PR #65（20261121000001: 関数の権限 / 20261121000002: 1 ユーザー 1 社）の実体
SELECT '4 pr65_function', 'create_company_with_owner(text)',
       CASE WHEN to_regprocedure('public.create_company_with_owner(text)') IS NULL THEN 'missing'
            ELSE concat_ws(' | ',
              'anon=' || CASE WHEN has_function_privilege('anon', to_regprocedure('public.create_company_with_owner(text)'), 'EXECUTE') THEN 'X' ELSE '-' END,
              'authenticated=' || CASE WHEN has_function_privilege('authenticated', to_regprocedure('public.create_company_with_owner(text)'), 'EXECUTE') THEN 'X' ELSE '-' END,
              'config=' || coalesce((SELECT array_to_string(proconfig, ',') FROM pg_proc WHERE oid = to_regprocedure('public.create_company_with_owner(text)')), '(none)')) END
UNION ALL
SELECT '4 pr65_function', 'get_my_company_ids()',
       'config=' || coalesce((SELECT array_to_string(proconfig, ',') FROM pg_proc WHERE oid = to_regprocedure('public.get_my_company_ids()')), '(none)')
UNION ALL
SELECT '4 pr65_constraint', 'company_members_user_id_key',
       coalesce((SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.company_members'::regclass AND conname = 'company_members_user_id_key'), '(none)')
UNION ALL
SELECT '4 pr65_counts', 'users_with_2plus_companies', count(*)::text
FROM (SELECT user_id FROM public.company_members GROUP BY user_id HAVING count(*) > 1) x
UNION ALL
-- 5. PR #68（20261122000001）の実体
SELECT '5 pr68_column', 'estimate_items.import_request_id',
       coalesce((SELECT data_type || ' | nullable=' || is_nullable FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'estimate_items' AND column_name = 'import_request_id'), '(none)')
UNION ALL
SELECT '5 pr68_constraint', 'estimate_items_company_import_request_key',
       coalesce((SELECT pg_get_constraintdef(oid) || ' | validated=' || convalidated FROM pg_constraint
                 WHERE connamespace = 'public'::regnamespace AND conname = 'estimate_items_company_import_request_key'), '(none)')
UNION ALL
SELECT '5 pr68_unique_on_estimate_items', conname, pg_get_constraintdef(oid)
FROM pg_constraint WHERE conrelid = 'public.estimate_items'::regclass AND contype IN ('p', 'u')
UNION ALL
-- 6. estimate_items の大きさ（一意インデックスを作る間の書き込み停止の目安）・RLS
SELECT '6 estimate_items', 'rows / total_size',
       (SELECT count(*) FROM public.estimate_items)::text || ' / ' || pg_size_pretty(pg_total_relation_size('public.estimate_items'))
UNION ALL
SELECT '6 estimate_items', 'company_id_null', (SELECT count(*) FROM public.estimate_items WHERE company_id IS NULL)::text
UNION ALL
SELECT '6 estimate_items_policy', policyname, cmd || ' | ' || coalesce(qual, '')
FROM pg_policies WHERE schemaname = 'public' AND tablename = 'estimate_items'
UNION ALL
SELECT '6 estimate_items_trigger', tgname, CASE WHEN tgenabled = 'D' THEN 'disabled' ELSE 'enabled' END
FROM pg_trigger WHERE tgrelid = 'public.estimate_items'::regclass AND NOT tgisinternal
UNION ALL
-- 7. PostgREST のスキーマ再読み込み（DDL のたびに自動で通知するイベントトリガーがあるか。無くても適用スクリプトが NOTIFY する）
SELECT '7 postgrest_event_trigger', evtname, 'event=' || evtevent || ' | enabled=' || evtenabled::text || ' | func=' || evtfoid::regproc::text
FROM pg_event_trigger WHERE evtfoid::regproc::text LIKE '%pgrst%' OR evtname LIKE '%pgrst%'
UNION ALL
-- 8. 30 秒を超えるトランザクション（あれば適用を待つ。lock_timeout 5 秒で適用が取り消される原因になる）
SELECT '8 long_transaction', pid::text, state || ' | age=' || (now() - xact_start)::text
FROM pg_stat_activity WHERE xact_start IS NOT NULL AND now() - xact_start > interval '30 seconds' AND pid <> pg_backend_pid()
UNION ALL
SELECT '9 server', 'server_version', current_setting('server_version')
ORDER BY 1, 2;
