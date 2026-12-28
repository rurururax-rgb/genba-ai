-- =====================================================================
-- 工程バーの色（schedule_items.bar_color）のロールバックスクリプト（Supabase SQL Editor 専用・手動実行）
--
-- ・人間の承認後にだけ実行する。
-- ・20261228000001 で追加した CHECK 制約・列と、migration 履歴（20261228000001 の 1 行）だけを 1 トランザクションで削除する。
--   制約を先に消してから列を消す。工程の行は消さない（指定した色の値だけが無くなり、すべて工種の自動の色に戻る）。
-- ・新しいアプリは列が無くても工程の表示・色に触れない保存ができる（色の変更だけが失敗する）。
--   それでも、先にアプリを色の機能の無い版に戻してから実行するのが安全（色を変えようとして失敗する画面を出さない）。
-- ・途中で失敗したら何も変わらない（エラーが出たら `ROLLBACK;` だけを実行してから状況を確認する）。
-- ・履歴を消した後も supabase/migrations/20261228000001_*.sql がリポジトリに残っていると、
--   CLI からは「未適用」に見え、次の supabase db push で再適用される。再適用しないならファイルも revert する。
-- =====================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $guard$
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NULL THEN
    RAISE EXCEPTION 'schedule-bar-color rollback aborted: supabase_migrations.schema_migrations not found';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261228000001')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'schedule_items' AND column_name = 'bar_color')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE connamespace = 'public'::regnamespace
                     AND conname = 'schedule_items_bar_color_format') THEN
    RAISE EXCEPTION 'schedule-bar-color rollback aborted: nothing to roll back (no history row, no column, no constraint)';
  END IF;
END
$guard$;

-- ── 1. CHECK 制約の削除 ──
ALTER TABLE public.schedule_items DROP CONSTRAINT IF EXISTS schedule_items_bar_color_format;

-- ── 2. 列の削除 ──
ALTER TABLE public.schedule_items DROP COLUMN IF EXISTS bar_color;

-- ── 3. migration 履歴の削除（この 1 行だけ） ──
DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261228000001';

NOTIFY pgrst, 'reload schema';

COMMIT;

-- ── 4. 最終照合（読み取りのみ。期待値: history_rows = 0, column_rows = 0, constraint_rows = 0） ──
SELECT
  (SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version = '20261228000001') AS history_rows,
  (SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'schedule_items' AND column_name = 'bar_color') AS column_rows,
  (SELECT count(*) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    AND conname = 'schedule_items_bar_color_format') AS constraint_rows;
