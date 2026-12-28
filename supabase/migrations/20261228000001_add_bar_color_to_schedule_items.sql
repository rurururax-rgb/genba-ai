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
