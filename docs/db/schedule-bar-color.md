# 工程バーの色（schedule_items.bar_color）の適用手順

migration: `supabase/migrations/20261228000001_add_bar_color_to_schedule_items.sql`

## 変更内容

| 項目 | 内容 |
|---|---|
| 列 | `schedule_items.bar_color TEXT`（NULL 許容・既定値なし） |
| 値 | `NULL` = 工種に合わせた自動の色 / `#RRGGBB` = 利用者が指定した色（API は大文字にそろえて保存） |
| 制約 | `schedule_items_bar_color_format`：`CHECK (bar_color IS NULL OR bar_color ~ '^#[0-9A-Fa-f]{6}$')` |
| 既存データ | 変更なし（すべて NULL = 従来どおりの自動の色） |
| RLS・権限 | 変更なし（既存の「自社データのみ」がそのまま効く） |
| ロック | 列の追加は表の書き換えなし。CHECK 制約の追加中は既存行の検査のため schedule_items の読み書きが止まる（行数に比例・通常は数秒以内） |

API：
- `POST /api/schedule-items`：`bar_color` 省略・`null` は自動の色、`#RRGGBB` は指定色。不正な値は 400
- `PATCH /api/schedule-items/[id]`：`bar_color` 省略は変更なし、`null` は自動の色に戻す、`#RRGGBB` は指定色。不正な値は 400
- `POST /api/schedule-items/batch`（AI 工程案の一括採用）：常に自動の色（`bar_color` は受け付けない）
- 画面は、色を指定・変更したときだけ `bar_color` を送る（ドラッグ・状態変更・色に触れない編集は送らない）

## 旧コード・新コードとの互換

| 組み合わせ | 動き |
|---|---|
| 旧コード + migration 適用後の DB | そのまま動く（旧コードは `bar_color` を読まず・書かない。指定済みの色も消さない） |
| 新コード + migration 未適用の DB | 工程の表示・ドラッグ・色に触れない追加と編集は動く（`bar_color` 列が無いエラーのときは列なしで読み直し、すべて自動の色で表示）。色の指定・変更の保存だけが 500 で失敗する（ほかの項目も保存されない） |
| 新コード + migration 適用後の DB | すべて動く |

## 安全な順序

1. **適用前の確認（読み取り専用）**：本番の SQL Editor で `docs/db/schedule-bar-color-status.sql` を実行し、`1 history` が `recorded=false`、`2 column` / `3 constraint` が `missing`、`6 locks` が `0` であることを確かめる。
2. **migration の適用（人間の承認後）**：次のどちらか 1 つだけを使う。
   - SQL Editor：`docs/db/schedule-bar-color-sql-editor-apply.sql` の全文を 1 回だけ実行する（ガード・検証・履歴の登録まで 1 トランザクション。最後の照合が `history_rows = 1, column_rows = 1, constraint_rows = 1, with_color = 0`）
   - CLI：`supabase db push`（このとき SQL Editor 用スクリプトは使わない）
3. **適用後の確認**：もう一度 `schedule-bar-color-status.sql` を実行し、`recorded=true`・`text | nullable=YES`・制約あり・行数が変わっていないことを確かめる。
4. **アプリの公開**：PR をマージして本番に公開する（migration より先に公開しても工程表は壊れないが、色の保存ができないため、migration を先にする）。
5. **公開後の確認**：架空の工程で色の指定・自動に戻す・ドラッグ後も色が残ることを確かめる。

## ロールバック

- **アプリだけ戻す**（色の機能を止める）：PR を revert して公開する。DB はそのままでよい（旧コードは列を無視する。指定済みの色は残り、再び公開すれば戻る）。
- **DB も戻す**：先にアプリを戻してから、`docs/db/schedule-bar-color-sql-editor-rollback.sql` を実行する（制約 → 列 → 履歴の 1 行を 1 トランザクションで削除。工程の行は消えず、指定した色の値だけが無くなる）。履歴を消した後も migration ファイルがリポジトリに残っていると `supabase db push` で再適用されるので、再適用しないならファイルも revert する。

## 検証（npm run test:db・隔離ローカル PostgreSQL）

`__tests__/db/schedule-bar-color.db.test.ts`
- 既存の工程を入れた DB に migration を適用：既存行は 1 行も変わらない・RLS と権限は変わらない・不正な色は DB の制約で拒否
- API（ログイン済みユーザー・RLS）：色を指定して登録・変更・省略で保持・null で自動に戻す・不正な色は 400・他社の工程は 404・AI 一括採用は自動の色
- migration 未適用の DB で新しいコード：取得・色に触れない作成と更新は動く、色の変更だけ 500
- SQL Editor 用スクリプト：本体が migration と一致・二重適用の防止・rollback と再適用
