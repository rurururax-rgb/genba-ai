/**
 * 工程バーの色（schedule_items.bar_color・migration 20261228000001）の DB 検証。
 *
 * 実行: npm run test:db
 *   隔離されたローカル PostgreSQL（embedded-postgres）に、この migration より前の全 migration を適用し、
 *   既存の工程（色なし）を入れてから migration を流す（本番の既存データとの互換を確かめる）。
 *   実際の API ルートを「ログイン済みユーザー（authenticated + RLS）」として動かす。本番・Preview の DB には接続しない。
 *   すべて架空のデータ。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Client } from 'pg'
import { NextRequest } from 'next/server'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startLocalPostgres, type LocalPostgres } from './helpers/local-postgres'
import { applyFullSchema } from './helpers/full-schema'
import { pgSupabase } from './helpers/pg-supabase'

const MIGRATION = '20261228000001_add_bar_color_to_schedule_items.sql'
const VERSION = '20261228000001'
const MIGRATION_SQL = readFileSync(`supabase/migrations/${MIGRATION}`, 'utf8')

let server: LocalPostgres
let admin: Client
/** API が使う接続（色の列が無い DB の検証では切り替える） */
let db: Client
let currentUser: string | undefined

vi.mock('@/lib/supabase/server', () => ({
  getServerClient: async () => pgSupabase(db, currentUser),
}))

const COMPANY_A = randomUUID()
const COMPANY_B = randomUUID()
const USER_A = randomUUID()
const USER_B = randomUUID()
const PA = randomUUID()
const PB = randomUUID()
const OLD_A1 = randomUUID()   // migration 前からある工程
const OLD_A2 = randomUUID()
const OLD_B = randomUUID()

async function seed(c: Client) {
  await c.query('INSERT INTO auth.users (id) VALUES ($1), ($2)', [USER_A, USER_B])
  await c.query('INSERT INTO companies (id, name) VALUES ($1, $2), ($3, $4)', [COMPANY_A, '架空A社', COMPANY_B, '架空B社'])
  await c.query('INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, $3), ($4, $5, $3)', [COMPANY_A, USER_A, 'owner', COMPANY_B, USER_B])
  await c.query(`INSERT INTO projects (id, company_id, name, status) VALUES ($1, $3, '架空A案件', 'collecting'), ($2, $4, '架空B案件', 'collecting')`, [PA, PB, COMPANY_A, COMPANY_B])
  await c.query(
    `INSERT INTO schedule_items (id, project_id, company_id, name, category, vendor_name, start_date, end_date, status, memo, sort_order) VALUES
       ($1, $4, $6, '既存 大工工事', '大工', '架空工務店', '2026-12-21', '2026-12-25', 'planned', '既存のメモ', 0),
       ($2, $4, $6, '既存 電気工事', '電気', NULL,        '2026-12-28', '2026-12-28', 'delayed', NULL, 1),
       ($3, $5, $7, '既存 B社の工程', '設備', '架空設備', '2026-12-21', '2026-12-22', 'planned', NULL, 0)`,
    [OLD_A1, OLD_A2, OLD_B, PA, PB, COMPANY_A, COMPANY_B])
}

const json = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
async function get(projectId: string) {
  const { GET } = await import('@/app/api/schedule-items/route')
  const res = await GET(new NextRequest(`http://localhost/api/schedule-items?project_id=${projectId}`))
  return { status: res.status, json: await res.json() as Array<Record<string, unknown>> }
}
async function post(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/schedule-items/route')
  const res = await POST(new NextRequest('http://localhost/api/schedule-items', json(body)))
  return { status: res.status, json: await res.json() as Record<string, unknown> }
}
async function patch(id: string, body: Record<string, unknown>) {
  const { PATCH } = await import('@/app/api/schedule-items/[id]/route')
  const res = await PATCH(new NextRequest(`http://localhost/api/schedule-items/${id}`, { ...json(body), method: 'PATCH' }), { params: Promise.resolve({ id }) })
  return { status: res.status, json: await res.json() as Record<string, unknown> }
}
async function adopt(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/schedule-items/batch/route')
  const res = await POST(new NextRequest('http://localhost/api/schedule-items/batch', json(body)))
  return { status: res.status, json: await res.json() as Record<string, unknown> }
}
const colorOf = async (id: string, c: Client = admin) => (await c.query('SELECT bar_color FROM schedule_items WHERE id = $1', [id])).rows[0]?.bar_color as string | null | undefined
const rowOf = async (id: string, c: Client = admin) => (await c.query('SELECT * FROM schedule_items WHERE id = $1', [id])).rows[0] as Record<string, unknown>

/** RLS ポリシー・権限の要約（migration の前後で比べる） */
const securitySnapshot = async (c: Client) => (await c.query(`SELECT
    (SELECT md5(string_agg(format('%s|%s|%s|%s|%s', policyname, cmd, roles, qual, with_check), ';' ORDER BY policyname)) FROM pg_policies WHERE tablename = 'schedule_items') AS policies,
    (SELECT relrowsecurity FROM pg_class WHERE oid = 'schedule_items'::regclass) AS rls,
    (SELECT md5(string_agg(format('%s|%s', grantee, privilege_type), ';' ORDER BY grantee, privilege_type)) FROM information_schema.role_table_grants WHERE table_name = 'schedule_items') AS grants`)).rows[0]

let beforeMigration: Record<string, unknown>
let oldRowsBefore: Record<string, unknown>[]

beforeAll(async () => {
  server = await startLocalPostgres()
  admin = await server.connect()
  await applyFullSchema(admin, { skip: [MIGRATION] })
  await seed(admin)
  beforeMigration = await securitySnapshot(admin)
  oldRowsBefore = (await admin.query('SELECT * FROM schedule_items ORDER BY id')).rows
  await admin.query(MIGRATION_SQL)
  db = admin
})

afterAll(async () => { await server?.stop() })

beforeEach(() => {
  currentUser = USER_A
  db = admin
})

describe('migration（既存データとの互換）', () => {
  it('NULL 許容の text 列と形式の CHECK 制約を追加する', async () => {
    const col = (await admin.query(`SELECT is_nullable, data_type, column_default FROM information_schema.columns WHERE table_name = 'schedule_items' AND column_name = 'bar_color'`)).rows[0]
    expect(col).toEqual({ is_nullable: 'YES', data_type: 'text', column_default: null })
    const con = (await admin.query(`SELECT pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint WHERE conname = 'schedule_items_bar_color_format'`)).rows[0]
    expect(con.convalidated).toBe(true)
    expect(con.def).toContain('bar_color')
  })

  it('既存の工程は 1 行も変わらない（色は NULL = 自動の色）', async () => {
    const after = (await admin.query('SELECT * FROM schedule_items ORDER BY id')).rows
    expect(after.map(r => { const { bar_color, ...rest } = r; void bar_color; return rest })).toEqual(oldRowsBefore)
    expect(after.every(r => r.bar_color === null)).toBe(true)
  })

  it('RLS ポリシー・RLS の有効化・権限は変わらない', async () => {
    expect(await securitySnapshot(admin)).toEqual(beforeMigration)
    expect(beforeMigration.rls).toBe(true)
  })

  it('DB の制約：#RRGGBB（大文字・小文字）と NULL だけ入る。不正な値は 23514', async () => {
    const id = randomUUID()
    await admin.query(`INSERT INTO schedule_items (id, project_id, company_id, name) VALUES ($1, $2, $3, '制約の確認')`, [id, PA, COMPANY_A])
    for (const ok of ['#3B82F6', '#3b82f6', null]) {
      await admin.query('UPDATE schedule_items SET bar_color = $2 WHERE id = $1', [id, ok])
    }
    for (const bad of ['#FFF', 'red', '#GGGGGG', '3B82F6', '#3B82F6 ', '#3B82F6FF', '']) {
      await expect(admin.query('UPDATE schedule_items SET bar_color = $2 WHERE id = $1', [id, bad])).rejects.toMatchObject({ code: '23514' })
    }
    await admin.query('DELETE FROM schedule_items WHERE id = $1', [id])
  })
})

describe('API（ログイン済みユーザー・RLS）', () => {
  it('取得：既存の工程は bar_color: null', async () => {
    const r = await get(PA)
    expect(r.status).toBe(200)
    expect(r.json.map(i => [i.id, i.bar_color])).toEqual([[OLD_A1, null], [OLD_A2, null]])
  })

  it('色を指定して新規登録（大文字にそろえて保存）・再読み込み後も同じ色', async () => {
    const r = await post({ project_id: PA, name: '架空 塗装', category: '塗装', bar_color: '#3b82f6' })
    expect(r.status).toBe(201)
    expect(r.json.bar_color).toBe('#3B82F6')
    expect(await colorOf(r.json.id as string)).toBe('#3B82F6')
    const again = await get(PA)
    expect(again.json.find(i => i.id === r.json.id)!.bar_color).toBe('#3B82F6')
  })

  it('色を指定しない新規登録は自動の色（NULL）', async () => {
    const r = await post({ project_id: PA, name: '架空 内装', category: 'クロス' })
    expect(r.status).toBe(201)
    expect(r.json.bar_color).toBeNull()
    expect(await colorOf(r.json.id as string)).toBeNull()
  })

  it('不正な色は 400 で断り、登録しない', async () => {
    const before = Number((await admin.query('SELECT count(*)::int AS n FROM schedule_items')).rows[0].n)
    for (const bad of ['#FFF', 'red', 123, '#12345G', { r: 1 }]) {
      const r = await post({ project_id: PA, name: '架空 不正な色', bar_color: bad })
      expect(r.status).toBe(400)
    }
    expect(Number((await admin.query('SELECT count(*)::int AS n FROM schedule_items')).rows[0].n)).toBe(before)
  })

  it('既存の工程の色を変える → 日程・メモ・状態だけの更新（bar_color 省略）では色を保つ → null で自動に戻す', async () => {
    expect((await patch(OLD_A1, { bar_color: '#D4A900' })).json.bar_color).toBe('#D4A900')
    expect(await colorOf(OLD_A1)).toBe('#D4A900')

    // ドラッグ（日程）・メモ・状態・一覧の状態変更と同じ送り方
    const dates = await patch(OLD_A1, { start_date: '2026-12-22', start_period: 'pm', end_date: '2026-12-26', end_period: 'am' })
    expect(dates.status).toBe(200)
    expect(dates.json.bar_color).toBe('#D4A900')
    await patch(OLD_A1, { memo: '架空のメモを更新' })
    await patch(OLD_A1, { status: 'in_progress' })
    expect(await rowOf(OLD_A1)).toMatchObject({ bar_color: '#D4A900', memo: '架空のメモを更新', status: 'in_progress', start_period: 'pm' })

    const reset = await patch(OLD_A1, { bar_color: null })
    expect(reset.status).toBe(200)
    expect(reset.json.bar_color).toBeNull()
    expect(await colorOf(OLD_A1)).toBeNull()
  })

  it('不正な色の更新は 400。色もほかの項目も変わらない', async () => {
    await patch(OLD_A2, { bar_color: '#1FA393' })
    const before = await rowOf(OLD_A2)
    const r = await patch(OLD_A2, { bar_color: 'blue', memo: '変わってはいけない' })
    expect(r.status).toBe(400)
    expect(await rowOf(OLD_A2)).toEqual(before)
  })

  it('他社の工程の色は変えられない（404）。B 社の行は変わらない', async () => {
    const before = await rowOf(OLD_B)
    const r = await patch(OLD_B, { bar_color: '#DC2626' })
    expect(r.status).toBe(404)
    expect(await rowOf(OLD_B)).toEqual(before)
    // B 社のユーザーには自社の工程として変えられる
    currentUser = USER_B
    expect((await patch(OLD_B, { bar_color: '#DC2626' })).status).toBe(200)
    expect(await colorOf(OLD_B)).toBe('#DC2626')
    // RLS：A 社のユーザーには B 社の工程の色が見えない
    currentUser = USER_A
    expect((await get(PB)).status).toBe(404)
  })

  it('AI 工程案の一括採用は自動の色（送られた値があっても NULL）', async () => {
    const r = await adopt({
      project_id: PA, draft_id: randomUUID(),
      items: [
        { name: '架空 AI 解体', category: '解体', start_date: '2027-01-05', end_date: '2027-01-06', start_period: 'am', end_period: 'pm' },
        { name: '架空 AI 外構', category: '外構', start_date: '2027-01-07', end_date: '2027-01-08', start_period: 'am', end_period: 'pm', bar_color: '#DC2626' },
      ],
    })
    expect(r.status).toBe(201)
    const rows = (await admin.query(`SELECT name, bar_color FROM schedule_items WHERE name LIKE '架空 AI%'`)).rows
    expect(rows).toHaveLength(2)
    expect(rows.every(r => r.bar_color === null)).toBe(true)
    // 採用後は色を変えられる
    const id = (await admin.query(`SELECT id FROM schedule_items WHERE name = '架空 AI 外構'`)).rows[0].id
    expect((await patch(id, { bar_color: '#8B74F0' })).json.bar_color).toBe('#8B74F0')
  })

  it('旧コードの書き方（bar_color を知らない UPDATE）でも指定した色は消えない', async () => {
    await patch(OLD_A2, { bar_color: '#DB5FA6' })
    await admin.query(`UPDATE schedule_items SET memo = '旧コードの更新', updated_at = now() WHERE id = $1`, [OLD_A2])
    expect(await colorOf(OLD_A2)).toBe('#DB5FA6')
  })
})

describe('migration 未適用の DB で新しいコードが動く（適用前に公開しても工程表は壊れない）', () => {
  let old: Client
  beforeAll(async () => {
    await server.createDatabase('before_bar_color')
    old = await server.connect('before_bar_color')
    await applyFullSchema(old, { skip: [MIGRATION] })
    await seed(old)
  })
  afterAll(async () => { await old?.end() })

  it('取得は bar_color: null で返る・色に触れない作成と更新はできる', async () => {
    db = old
    const list = await get(PA)
    expect(list.status).toBe(200)
    expect(list.json.every(i => i.bar_color === null)).toBe(true)
    const created = await post({ project_id: PA, name: '架空 列なしでの作成' })
    expect(created.status).toBe(201)
    expect(created.json.bar_color).toBeNull()
    const moved = await patch(OLD_A1, { start_date: '2026-12-23', end_date: '2026-12-26' })
    expect(moved.status).toBe(200)
    expect(moved.json).toMatchObject({ start_date: '2026-12-23', bar_color: null })
  })

  it('色の変更だけは保存できず 500（ほかの項目も変わらない）', async () => {
    db = old
    const before = await rowOf(OLD_A2, old)
    const r = await patch(OLD_A2, { bar_color: '#3B82F6', memo: '変わってはいけない' })
    expect(r.status).toBe(500)
    expect(await rowOf(OLD_A2, old)).toEqual(before)
  })
})

describe('SQL Editor 用スクリプト（docs/db/schedule-bar-color-*.sql）', () => {
  const APPLY = readFileSync('docs/db/schedule-bar-color-sql-editor-apply.sql', 'utf8')
  const ROLLBACK = readFileSync('docs/db/schedule-bar-color-sql-editor-rollback.sql', 'utf8')
  const STATUS = readFileSync('docs/db/schedule-bar-color-status.sql', 'utf8')
  let n = 0

  /** migration 未適用・履歴の表あり（本番の SQL Editor 適用前と同じ状態）の DB */
  async function editorDb() {
    const name = `editor_bar_color_${++n}`
    await server.createDatabase(name)
    const c = await server.connect(name)
    await applyFullSchema(c, { skip: [MIGRATION] })
    await seed(c)
    await c.query(`CREATE SCHEMA supabase_migrations;
      CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text);
      INSERT INTO supabase_migrations.schema_migrations (version) VALUES ('20261122000001');`)
    return c
  }
  async function run(c: Client, sql: string) {
    try {
      const r = await c.query(sql) as unknown as Array<{ command: string; rows: Record<string, unknown>[] }> | { rows: Record<string, unknown>[] }
      const list = Array.isArray(r) ? r : [r]
      return list.filter(x => 'command' in x ? x.command === 'SELECT' : true).at(-1)?.rows ?? []
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined)
      throw e
    }
  }
  const state = async (c: Client) => (await c.query(`SELECT
      (SELECT count(*)::int FROM supabase_migrations.schema_migrations WHERE version = '${VERSION}') AS history_rows,
      (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'schedule_items' AND column_name = 'bar_color') AS column_rows,
      (SELECT count(*)::int FROM pg_constraint WHERE conname = 'schedule_items_bar_color_format') AS constraint_rows,
      (SELECT count(*)::int FROM schedule_items) AS items`)).rows[0]

  it('適用スクリプトの migration 本体は migration ファイルと 1 文字も違わない', () => {
    const start = APPLY.indexOf('-- >>> MIGRATION BODY\n')
    const end = APPLY.lastIndexOf('-- <<< MIGRATION BODY')
    expect(start).toBeGreaterThan(0)
    expect(APPLY.slice(start + '-- >>> MIGRATION BODY\n'.length, end)).toBe(MIGRATION_SQL)
  })

  it('status（読み取り専用）→ apply → status：列・制約・履歴が 1 つずつ増え、既存の工程は変わらない', async () => {
    const c = await editorDb()
    await c.query('BEGIN READ ONLY')
    const pre = (await c.query(STATUS)).rows
    await c.query('ROLLBACK')
    expect(pre.find(r => r.section === '1 history' && r.item === VERSION)!.detail).toBe('recorded=false')
    expect(pre.find(r => r.section === '2 column')!.detail).toBe('missing')
    expect(await run(c, APPLY)).toEqual([{ history_rows: '1', column_rows: '1', constraint_rows: '1', with_color: '0' }])
    expect(await state(c)).toEqual({ history_rows: 1, column_rows: 1, constraint_rows: 1, items: 3 })
    expect((await c.query(`SELECT name FROM supabase_migrations.schema_migrations WHERE version = '${VERSION}'`)).rows[0].name).toBe('add_bar_color_to_schedule_items')
    await c.query('BEGIN READ ONLY')
    const post = (await c.query(STATUS)).rows
    await c.query('ROLLBACK')
    expect(post.find(r => r.section === '1 history' && r.item === VERSION)!.detail).toBe('recorded=true')
    expect(post.find(r => r.section === '2 column')!.detail).toBe('text | nullable=YES')
    expect(post.find(r => r.section === '5 rows')!.detail).toBe('3')
    await c.end()
  })

  it('二度目の apply は履歴で止まる・履歴なしで列だけある DB でも止まる', async () => {
    const c = await editorDb()
    await run(c, APPLY)
    await expect(run(c, APPLY)).rejects.toThrow(/already recorded/)
    expect(await state(c)).toEqual({ history_rows: 1, column_rows: 1, constraint_rows: 1, items: 3 })
    await c.end()
    const d = await editorDb()
    await d.query(MIGRATION_SQL)
    await expect(run(d, APPLY)).rejects.toThrow(/history is missing/)
    await d.end()
  })

  it('rollback：制約・列・履歴の 1 行だけを消す（工程は残る）。二度目はガードで止まり、適用し直せる', async () => {
    const c = await editorDb()
    await run(c, APPLY)
    await c.query(`UPDATE schedule_items SET bar_color = '#3B82F6' WHERE id = $1`, [OLD_A1])
    expect(await run(c, ROLLBACK)).toEqual([{ history_rows: '0', column_rows: '0', constraint_rows: '0' }])
    expect(await state(c)).toEqual({ history_rows: 0, column_rows: 0, constraint_rows: 0, items: 3 })
    expect((await c.query('SELECT name FROM schedule_items WHERE id = $1', [OLD_A1])).rows[0].name).toBe('既存 大工工事')
    await expect(run(c, ROLLBACK)).rejects.toThrow(/nothing to roll back/)
    expect(await run(c, APPLY)).toEqual([{ history_rows: '1', column_rows: '1', constraint_rows: '1', with_color: '0' }])
    await c.end()
  })
})
