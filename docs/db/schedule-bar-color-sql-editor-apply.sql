-- =====================================================================
-- 工程バーの色（schedule_items.bar_color）の本番適用スクリプト（Supabase SQL Editor 専用・手動実行）
--
-- ・supabase db push / supabase migration up では使わない（CLI は migration ファイルを直接使い、履歴も CLI が記録する）。
-- ・人間の承認後に、先に docs/db/schedule-bar-color-status.sql（読み取り専用）で状況を確かめてから、このファイルの全文を
--   SQL Editor に貼り付けて 1 回だけ実行する。
-- ・全体を 1 つのトランザクションで実行する。途中のどこで失敗しても、列・制約・migration 履歴のどれも残らない
--   （エラーが出たら、続けて `ROLLBACK;` だけを実行してから状況を確認する）。
-- ・二重適用の防止: 履歴（supabase_migrations.schema_migrations）に 20261228000001 があれば止まる。
--   履歴が無いのに列・制約だけある（想定外の状態）ときも止まる（手で直さず、状況を確認する）。
-- ・行うのは schedule_items への列 1 つ（NULL 許容）と CHECK 制約 1 つの追加・履歴の登録だけ。
--   RLS ポリシー・権限・既存の制約・トリガー・業務データは変えない（変わっていないことを適用後に照合する）。
-- ・CHECK 制約の追加中は schedule_items の読み書きが止まる（ACCESS EXCLUSIVE。コミットまで。行数が少ないため数秒以内）。
--   ロック待ちは lock_timeout = 5s で打ち切って全体を取り消す（55P03 が出たら時間をおいて再実行する）。
-- ・「-- >>> MIGRATION BODY」から「-- <<< MIGRATION BODY」までは
--   supabase/migrations/20261228000001_add_bar_color_to_schedule_items.sql と 1 文字も違わない
--   （npm run test:db で照合している）。
-- 手順の全体: docs/db/schedule-bar-color.md
-- =====================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- ── 0. 適用前のガード（どれかに当てはまれば何もせずに止まる） ──
DO $guard$
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NULL THEN
    RAISE EXCEPTION 'schedule-bar-color apply aborted: supabase_migrations.schema_migrations not found';
  END IF;
  IF EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261228000001') THEN
    RAISE EXCEPTION 'schedule-bar-color apply aborted: version 20261228000001 is already recorded';
  END IF;
  -- 履歴なしで列・制約だけある（想定外の状態）なら触らない
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'schedule_items' AND column_name = 'bar_color')
     OR EXISTS (SELECT 1 FROM pg_constraint WHERE connamespace = 'public'::regnamespace
                AND conname = 'schedule_items_bar_color_format') THEN
    RAISE EXCEPTION 'schedule-bar-color apply aborted: column or constraint already exists (history is missing)';
  END IF;
  -- 適用後に RLS ポリシー・テーブル権限・既存の制約・トリガー・行数が変わっていないことを確かめるため、適用前の状態を記録する
  PERFORM set_config('sbc.policies', (
    SELECT coalesce(md5(string_agg(format('%s|%s|%s|%s|%s|%s', tablename, policyname, cmd, roles, qual, with_check), ';'
                                   ORDER BY tablename, policyname)), '')
    FROM pg_policies WHERE schemaname = 'public'
  ), true);
  PERFORM set_config('sbc.grants', (
    SELECT coalesce(md5(string_agg(format('%s|%s|%s', table_name, grantee, privilege_type), ';'
                                   ORDER BY table_name, grantee, privilege_type)), '')
    FROM information_schema.role_table_grants WHERE table_schema = 'public'
  ), true);
  PERFORM set_config('sbc.constraints', (
    SELECT coalesce(md5(string_agg(format('%s|%s|%s|%s', conrelid::regclass, conname, convalidated, pg_get_constraintdef(oid)), ';'
                                   ORDER BY conrelid::regclass::text, conname)), '')
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace
  ), true);
  PERFORM set_config('sbc.triggers', (
    SELECT coalesce(md5(string_agg(format('%s|%s|%s', tgrelid::regclass, tgname, tgenabled), ';'
                                   ORDER BY tgrelid::regclass::text, tgname)), '')
    FROM pg_trigger WHERE NOT tgisinternal AND tgrelid = to_regclass('public.schedule_items')
  ), true);
  PERFORM set_config('sbc.rows', (SELECT count(*)::text FROM public.schedule_items), true);
END
$guard$;

-- ── 1. migration 本体 ──
-- >>> MIGRATION BODY
-- ============================================================
-- schedule_items 工程バーの色（利用者が工程ごとに指定する色）
--
-- 目的:
--   工程表のバーの色を、工程ごとに利用者が指定して保存できるようにする。
--   指定しない工程は従来どおり工種（category）から自動で色を決める。
--
-- 追加する列（NULL 許容・既定値なし・既存行は NULL のまま。backfill しない）:
--   bar_color … NULL = 工種に合わせた自動の色 / '#RRGGBB' = 指定した色
--
-- 制約:
--   CHECK (bar_color IS NULL OR bar_color ~ '^#[0-9A-Fa-f]{6}$')
--   API でも同じ形式を検証し、不正な値は 400 で断る（DB の制約は最後の守り）。
--
-- RLS: schedule_items の既存ポリシー（自社データのみ）がそのまま適用される。ポリシー・関数・権限は追加・変更しない。
-- 既存データ: DELETE / UPDATE / TRUNCATE なし。
-- ロック: ADD COLUMN（既定値なし）は表の書き換えなし。ADD CONSTRAINT CHECK は既存行の検査の間
--   schedule_items への読み書きを止める（行数に比例。既存行はすべて NULL なので検査は通る）。
-- 旧コードとの互換: 旧コードはこの列を読まず・書かないので、適用後も旧コードはそのまま動く。
-- ロールバック: docs/db/schedule-bar-color-sql-editor-rollback.sql（制約 → 列の順に削除）
-- ============================================================

ALTER TABLE schedule_items
  ADD COLUMN IF NOT EXISTS bar_color TEXT;

ALTER TABLE schedule_items
  ADD CONSTRAINT schedule_items_bar_color_format
  CHECK (bar_color IS NULL OR bar_color ~ '^#[0-9A-Fa-f]{6}$');

COMMENT ON COLUMN schedule_items.bar_color IS
  '工程表のバーの色。NULL は工種に合わせた自動の色、#RRGGBB は利用者が指定した色';
-- <<< MIGRATION BODY

-- ── 2. 検証（ここで失敗すれば全体が取り消される） ──
DO $verify$
DECLARE
  v_text text;
BEGIN
  SELECT format('%s|%s', data_type, is_nullable) INTO v_text FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'schedule_items' AND column_name = 'bar_color';
  IF v_text IS DISTINCT FROM 'text|YES' THEN
    RAISE EXCEPTION 'schedule-bar-color verify failed: unexpected column (%)', v_text;
  END IF;
  SELECT pg_get_constraintdef(oid) INTO v_text FROM pg_constraint
   WHERE connamespace = 'public'::regnamespace AND conname = 'schedule_items_bar_color_format' AND convalidated;
  IF v_text IS NULL OR v_text NOT LIKE 'CHECK (%bar_color%' THEN
    RAISE EXCEPTION 'schedule-bar-color verify failed: unexpected constraint (%)', v_text;
  END IF;
  -- 既存の制約は変わっていない。増えたのは上の 1 つだけ
  SELECT coalesce(md5(string_agg(format('%s|%s|%s|%s', conrelid::regclass, conname, convalidated, pg_get_constraintdef(oid)), ';'
                                   ORDER BY conrelid::regclass::text, conname)), '')
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conname <> 'schedule_items_bar_color_format' INTO v_text;
  IF v_text IS DISTINCT FROM current_setting('sbc.constraints', true) THEN
    RAISE EXCEPTION 'schedule-bar-color verify failed: existing constraints changed';
  END IF;
  SELECT coalesce(md5(string_agg(format('%s|%s|%s|%s|%s|%s', tablename, policyname, cmd, roles, qual, with_check), ';'
                                   ORDER BY tablename, policyname)), '')
    FROM pg_policies WHERE schemaname = 'public' INTO v_text;
  IF v_text IS DISTINCT FROM current_setting('sbc.policies', true) THEN
    RAISE EXCEPTION 'schedule-bar-color verify failed: RLS policies changed';
  END IF;
  SELECT coalesce(md5(string_agg(format('%s|%s|%s', table_name, grantee, privilege_type), ';'
                                   ORDER BY table_name, grantee, privilege_type)), '')
    FROM information_schema.role_table_grants WHERE table_schema = 'public' INTO v_text;
  IF v_text IS DISTINCT FROM current_setting('sbc.grants', true) THEN
    RAISE EXCEPTION 'schedule-bar-color verify failed: table privileges changed';
  END IF;
  SELECT coalesce(md5(string_agg(format('%s|%s|%s', tgrelid::regclass, tgname, tgenabled), ';'
                                   ORDER BY tgrelid::regclass::text, tgname)), '')
    FROM pg_trigger WHERE NOT tgisinternal AND tgrelid = to_regclass('public.schedule_items') INTO v_text;
  IF v_text IS DISTINCT FROM current_setting('sbc.triggers', true) THEN
    RAISE EXCEPTION 'schedule-bar-color verify failed: triggers changed';
  END IF;
  -- 業務データは変えていない（行数が同じ・新しい列はすべて NULL）
  IF (SELECT count(*)::text FROM public.schedule_items) IS DISTINCT FROM current_setting('sbc.rows', true)
     OR EXISTS (SELECT 1 FROM public.schedule_items WHERE bar_color IS NOT NULL) THEN
    RAISE EXCEPTION 'schedule-bar-color verify failed: schedule_items rows changed';
  END IF;
END
$verify$;

-- ── 3. migration 履歴の登録（ここまで成功した場合だけ到達する。CLI が同じ migration を二度流さないように） ──
DO $history$
BEGIN
  INSERT INTO supabase_migrations.schema_migrations (version) VALUES ('20261228000001');
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'supabase_migrations' AND table_name = 'schema_migrations' AND column_name = 'name'
  ) THEN
    EXECUTE 'UPDATE supabase_migrations.schema_migrations SET name = $1 WHERE version = $2'
      USING 'add_bar_color_to_schedule_items', '20261228000001';
  END IF;
END
$history$;

-- PostgREST に新しい列を読み込ませる（通知はコミット時に送られる）
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ── 4. 最終照合（読み取りのみ。期待値: history_rows = 1, column_rows = 1, constraint_rows = 1, with_color = 0） ──
SELECT
  (SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version = '20261228000001') AS history_rows,
  (SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'schedule_items' AND column_name = 'bar_color') AS column_rows,
  (SELECT count(*) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    AND conname = 'schedule_items_bar_color_format' AND convalidated) AS constraint_rows,
  (SELECT count(*) FROM public.schedule_items WHERE bar_color IS NOT NULL) AS with_color;
