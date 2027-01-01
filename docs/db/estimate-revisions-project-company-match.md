# KI-002 PR-5: 見積履歴（estimate_revisions）の案件・会社の一致

migration: `supabase/migrations/20261219000001_enforce_estimate_revisions_project_company_match.sql`

## 問題

`estimate_revisions` の RLS ポリシー（自社データのみ）は、行の `company_id` が自社かどうかしか見ない。
`project_id` の外部キーは RLS を通らないため、PostgREST（`/rest/v1/estimate_revisions`）や service_role から、
`company_id` = 自社・`project_id` = 他社の案件 という見積履歴を登録・付け替えできた。

- 2026-12-17、新しい検証 DB（genba-ai-preview-tokyo）で、架空の 2 社の実ユーザーにより再現（登録 HTTP 201・付け替え HTTP 200）。
- 他社の行・案件は見えない（情報漏えいは無い）。
- ただし `UNIQUE (project_id, rev_number)` があるため、他社の案件 ID を知っていれば、その案件の版番号を先に埋めて
  **その会社の見積履歴の保存を失敗させられる**（他社への妨害）。
- アプリの API（`POST /api/estimate-revisions`）は書き込み前に `isActiveProject()` で案件の会社を確かめるため、
  API を通る書き込みには影響しない。更新・削除の API は無い。

## 修正

他テーブル（20261013000002・20261014000001）と同じ形。

1. 複合外部キー `estimate_revisions_project_company_fkey`:
   `(project_id, company_id) → projects (id, company_id)`、ON DELETE CASCADE（既存の `project_id` の外部キーと同じ。変えない）。
   参照先は 20261013000002 で作った `projects_id_company_id_key`（新しく作らない）。
2. `project_id`・`company_id` を NOT NULL にする。

### NULL の扱い（NOT NULL にした理由）

複合外部キー（MATCH SIMPLE）は、どちらかの列が NULL だと一致を確かめない。

| 組み合わせ | 外部キーだけの場合 | この PR |
|---|---|---|
| company_id = NULL・project_id = 他社の案件 | 素通り（service_role で再現） | 23502 で拒否 |
| company_id = 自社・project_id = NULL | 作れる（案件のない見積履歴） | 23502 で拒否 |

- 20261014000001 では、`project_id` が NULL の行を正当に持つテーブルがあるため CHECK (project_id IS NULL OR company_id IS NOT NULL) にした。
  見積履歴にはそうした行が無いため、NOT NULL で両方を塞ぐ。
- アプリは常に両方を入れて INSERT する（`app/api/estimate-revisions/route.ts`）。`lib/qa/estimate-fixture-backend.ts` は GET だけ。
- 本番・新しい検証 DB とも、NULL の行・食い違う行は 0 件（適用前に precheck ⑤ で確かめる。0 でなければ migration は止まる）。

### 変えないもの

既存の単独の外部キー（`project_id` → projects ON DELETE CASCADE、`company_id` → companies）・`UNIQUE (project_id, rev_number)`・
RLS ポリシー・テーブル権限・列・トリガー・業務データ。

### 影響

- 見積履歴がある案件では、`projects.company_id` を変更できなくなる（アプリに変更する経路は無い。他テーブルと同じ）。

## 表が migration に無いこと（依存関係）

`estimate_revisions` は本番で直接作られ、リポジトリの migration に CREATE TABLE が無い
（2026-12-17 に作った「本番にあって migration に無い構造」の差分一覧の D2。リポジトリ外の作業記録）。

- この migration は表を作らない。表が無ければ、制約を省略せずに
  `estimate-revisions-project-company precondition failed: table public.estimate_revisions does not exist ...` で止まる。
- 本番・新しい検証 DB には表があるため、そのまま適用できる。
- `npm run test:db` は、本番と同じ形の代用定義（`__tests__/db/helpers/full-schema.ts` の `ESTIMATE_REVISIONS_SQL`）を
  この migration の直前に置く。代用定義には本番と同じ `UNIQUE (project_id, rev_number)` を加えた。
- migration だけで新しい環境を作る場合は、表を作る migration（本番の定義の書き起こし）が先に必要。別 PR で扱う（上記 D2）。

## 適用手順（本番は人間の承認後）

1. `docs/db/estimate-revisions-project-company-precheck.sql`（読み取りのみ）
   - ① 20261013000002 だけ記録済み ② 両列 uuid・NULL 可 ③ 既存の制約 4 つ・新しい外部キーは無い
     ④ `projects_id_company_id_key` がある ⑤ mismatched / orphan / null_project / null_company がすべて 0
2. 必要ならバックアップ
3. `docs/db/estimate-revisions-project-company-sql-editor-apply.sql` を SQL Editor で 1 回
   - 1 トランザクション。履歴の二重登録・履歴なしの制約・食い違いがあれば何もせずに止まる。
   - 中で、制約（新しい 1 つ以外）・RLS・権限・トリガー・見積履歴の全行が変わっていないことを照合する。
   - 期待値: `history_rows = 1, fkey_rows = 1, not_null_columns = 2, mismatched = 0`
4. `docs/db/estimate-revisions-project-company-verify.sql`（読み取りのみ）
5. 取り消す場合: `docs/db/estimate-revisions-project-company-sql-editor-rollback.sql`
   （外部キー → NOT NULL → 履歴の 1 行の順に戻す。業務データは変えない）

ロック: 制約の追加中は `estimate_revisions` の書き込みが止まる（行数が少ないため数秒以内）。lock_timeout 5 秒で打ち切る。

## テスト（`__tests__/db/estimate-revisions-project-company.db.test.ts`）

- 修正前の再現: 他社案件への登録・付け替え（authenticated）、company_id = NULL の素通り・案件なしの行（service_role）、
  他社の版番号を埋めて保存を失敗させる妨害
- 適用: 食い違い・NULL・表が無い・ON DELETE が違うときは止まる（何も変えない）。増えるのは外部キー 1 つと NOT NULL だけ。
  既存の見積履歴・RLS・権限は変わらない。再適用しても増えない
- 適用後: 自社案件への登録・更新・同じ会社の別案件への付け替えはできる。他社案件への登録・付け替えは 23503。
  NULL は 23502。他社の見積履歴は閲覧・更新・削除できない（0 行）。会社 ID の付け替えは 42501。
  版番号の一意制約は維持。案件の削除で見積履歴も消える（CASCADE）
- SQL Editor 用スクリプト: 本体が migration と 1 文字も違わない、precheck → apply → verify、食い違いで止まる、二重適用・履歴なしの制約で止まる、
  rollback → 再適用、ロック待ち 5 秒で取り消し

## 新しい検証 DB への適用結果（2026-12-19・genba-ai-preview-tokyo）

本番 DB には接続・適用していない。

- precheck: 20261013000002 だけ記録済み・両列 NULL 可・既存の制約 4 つ・`projects_id_company_id_key` あり・
  2 行で mismatched / orphan / null_project / null_company はすべて 0
- apply（このスクリプトをそのまま）: エラーなし。`history_rows = 1, fkey_rows = 1, not_null_columns = 2, mismatched = 0`
- verify: 期待どおり（外部キーは検証済み・両列 NOT NULL・既存の制約 4 つは残る）
- 適用前後の差: public スキーマは NOT NULL 2 列と外部キー 1 つ（とそのコメント）だけ。ACL・RLS・所有者、見積履歴・案件の全行は変化なし
- Supabase CLI: `migration list` は 40 件すべてローカルと一致、`db push --dry-run` は「up to date」（実際の db push はしていない）
- 架空の 2 社の実ユーザーによる再確認（REST API）: 18 項目すべて PASS
  - 前回成功した「自社の会社 ID ＋ 他社の案件 ID での登録」「他社の案件への付け替え」は 409（23503）で拒否
  - NULL での回避は 400（23502）または 403（42501）で拒否
  - 他社の見積履歴は閲覧・更新・削除できない（0 行）。自社の登録・更新・削除・版番号の一意制約（409 / 23505）は従来どおり
  - B は、前回 A が先に埋められた版番号でも保存できる（妨害できない）
  - B のデータは再確認の前後で完全一致
