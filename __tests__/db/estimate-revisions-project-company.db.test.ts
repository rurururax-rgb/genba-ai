/**
 * KI-002 PR-5: 見積履歴（estimate_revisions）の「案件」と「会社」の一致（migration 20261219000001）の DB 検証。
 *
 * 実行: npm run test:db
 *   隔離されたローカル PostgreSQL（embedded-postgres）にリポジトリの全 migration を適用して検証する。
 *   本番・Preview の DB には接続しない。estimate_revisions は本番で直接作られた表のため、本番と同じ形の代用定義
 *   （helpers/full-schema.ts の ESTIMATE_REVISIONS_SQL）を、この migration の直前に置く。
 *
 * 1. 修正前の DB で、ログイン済みユーザーが PostgREST と同じ権限（authenticated + RLS）で
 *    company_id = 自社・project_id = 他社の案件 という見積履歴を直接 INSERT / UPDATE でき、
 *    他社の版番号を埋めてその会社の保存を失敗させられることを再現する。
 * 2. 食い違い・NULL・表が無いときは、migration は何も変えずに止まる。
 * 3. 適用後はロール・経路にかかわらず拒否され、正常な操作・版番号の一意制約・案件削除時の CASCADE は変わらない。
 * 4. SQL Editor 用の確認・適用・ロールバック・確認スクリプト（docs/db/estimate-revisions-project-company-*.sql）を検証する。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readMigration, startLocalPostgres, type LocalPostgres } from './helpers/local-postgres'
import { applyFullSchema, ESTIMATE_REVISIONS_MATCH as MIGRATION } from './helpers/full-schema'

const FKEY = 'estimate_revisions_project_company_fkey'

let server: LocalPostgres
let admin: Client
let userA: Client
let userB: Client

const COMPANY_A = randomUUID()
const COMPANY_B = randomUUID()
const USER_A = randomUUID()
const USER_B = randomUUID()
let PROJECT_A: string
let PROJECT_A2: string
let PROJECT_B: string

async function seed(c: Client) {
  await c.query('INSERT INTO auth.users (id) VALUES ($1), ($2)', [USER_A, USER_B])
  await c.query('INSERT INTO companies (id, name) VALUES ($1, $2), ($3, $4)', [COMPANY_A, 'A社', COMPANY_B, 'B社'])
  await c.query('INSERT INTO company_members (company_id, user_id) VALUES ($1, $2), ($3, $4)', [COMPANY_A, USER_A, COMPANY_B, USER_B])
}

async function newProject(c: Client, companyId: string): Promise<string> {
  const { rows } = await c.query('INSERT INTO projects (company_id) VALUES ($1) RETURNING id', [companyId])
  return rows[0].id
}

const insertRev = (c: Client, companyId: string | null, projectId: string | null, rev: number, label = 'テスト') =>
  c.query(
    `INSERT INTO estimate_revisions (company_id, project_id, rev_number, label, snapshot, total)
     VALUES ($1, $2, $3, $4, '{"items":[]}'::jsonb, 1000) RETURNING id`,
    [companyId, projectId, rev, label])

/** service_role 相当の superuser で作る（RLS・外部キーは通常どおり効く） */
async function newRev(companyId: string | null, projectId: string | null, rev: number, c: Client = admin): Promise<string> {
  const { rows } = await insertRev(c, companyId, projectId, rev)
  return rows[0].id
}

async function revOf(id: string) {
  const { rows } = await admin.query('SELECT company_id, project_id, rev_number, label FROM estimate_revisions WHERE id = $1', [id])
  return rows[0] as { company_id: string | null; project_id: string | null; rev_number: number; label: string } | undefined
}

/** PostgREST と同じ形（ロール + JWT の sub）で 1 トランザクション実行する */
async function asUser<T>(c: Client, userId: string | null, fn: () => Promise<T>, role = 'authenticated'): Promise<T> {
  await c.query('BEGIN')
  await c.query(`SET LOCAL ROLE ${role}`)
  await c.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [userId ?? ''])
  try {
    const r = await fn()
    await c.query('COMMIT')
    return r
  } catch (e) {
    await c.query('ROLLBACK')
    throw e
  }
}

async function pgError(p: Promise<unknown>): Promise<{ code: string; message: string; constraint?: string }> {
  try {
    await p
  } catch (e) {
    const err = e as { code: string; message: string; constraint?: string }
    return { code: err.code, message: err.message, constraint: err.constraint }
  }
  throw new Error('expected an error')
}

/** supabase の migration と同じく 1 ファイル = 1 トランザクションで流す */
async function applyMigration(c: Client) {
  await c.query('BEGIN')
  try {
    await c.query(readMigration(MIGRATION))
    await c.query('COMMIT')
  } catch (e) {
    await c.query('ROLLBACK')
    throw e
  }
}

async function allConstraints(c: Client) {
  const { rows } = await c.query(`
    SELECT conrelid::regclass::text AS tbl, conname, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`)
  return rows as { tbl: string; conname: string; convalidated: boolean; def: string }[]
}
async function policies(c: Client) {
  const { rows } = await c.query(`
    SELECT tablename, policyname, cmd, roles::text, qual, with_check FROM pg_policies
    WHERE schemaname = 'public' ORDER BY tablename, policyname`)
  return rows
}
async function tablePrivileges(c: Client) {
  const { rows } = await c.query(`
    SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
    WHERE table_schema = 'public' ORDER BY 1, 2, 3`)
  return rows
}
async function nullability(c: Client) {
  const { rows } = await c.query(`
    SELECT column_name, is_nullable FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'estimate_revisions' AND column_name IN ('project_id', 'company_id')
    ORDER BY 1`)
  return Object.fromEntries(rows.map(r => [r.column_name, r.is_nullable]))
}
async function revisions(c: Client) {
  const { rows } = await c.query(
    'SELECT id, project_id, company_id, rev_number, label, snapshot, total, created_at FROM estimate_revisions ORDER BY id')
  return rows
}

beforeAll(async () => {
  server = await startLocalPostgres()
  await server.createDatabase('erpc')
  admin = await server.connect('erpc')
  await applyFullSchema(admin, { skip: [MIGRATION] })
  await seed(admin)
  PROJECT_A = await newProject(admin, COMPANY_A)
  PROJECT_A2 = await newProject(admin, COMPANY_A)
  PROJECT_B = await newProject(admin, COMPANY_B)
  userA = await server.connect('erpc')
  userB = await server.connect('erpc')
}, 120_000)

afterAll(async () => {
  await server?.stop()
})

// 正常な既存の見積履歴（適用の前後で変わらないこと・案件削除で消えることを確かめる）
let REV_A1: string
let REV_A2_1: string
let REV_B1: string

// ── 1. 修正前: 抜け道の再現 ───────────────────────────────────

/** 再現で作った行（適用前に人間が解消する想定。隔離 DB なのでテストが消す） */
const reproduced: string[] = []

describe('修正前（20261219000001 未適用）: PostgREST と同じ権限で他社の案件を指定できてしまう', () => {
  it('前提: 代用定義は本番と同じ形（単独の外部キー・版番号の一意制約・RLS）で、新しい制約は無い', async () => {
    REV_A1 = await newRev(COMPANY_A, PROJECT_A, 1)
    REV_A2_1 = await newRev(COMPANY_A, PROJECT_A2, 1)
    REV_B1 = await newRev(COMPANY_B, PROJECT_B, 1)
    const defs = (await allConstraints(admin)).filter(c => c.tbl === 'estimate_revisions').map(c => [c.conname, c.def])
    expect(defs).toEqual([
      ['estimate_revisions_company_id_fkey', 'FOREIGN KEY (company_id) REFERENCES companies(id)'],
      ['estimate_revisions_pkey', 'PRIMARY KEY (id)'],
      ['estimate_revisions_project_id_fkey', 'FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE'],
      ['estimate_revisions_project_id_rev_number_key', 'UNIQUE (project_id, rev_number)'],
    ])
    expect(await nullability(admin)).toEqual({ company_id: 'YES', project_id: 'YES' })
  })

  it('直接 INSERT（company_id = 自社, project_id = 他社の案件）が成功し、他社はその版番号で保存できなくなる', async () => {
    const { rows } = await asUser(userA, USER_A, () => insertRev(userA, COMPANY_A, PROJECT_B, 2, '他社案件への紐付け'))
    reproduced.push(rows[0].id)
    expect(await revOf(rows[0].id)).toMatchObject({ company_id: COMPANY_A, project_id: PROJECT_B })
    // B からは見えない
    const seen = await asUser(userB, USER_B, () => userB.query('SELECT id FROM estimate_revisions WHERE project_id = $1', [PROJECT_B]))
    expect(seen.rows.map(r => r.id)).toEqual([REV_B1])
    // B が次の版（2）を保存しようとすると一意制約で失敗する
    const e = await pgError(asUser(userB, USER_B, () => insertRev(userB, COMPANY_B, PROJECT_B, 2)))
    expect(e).toMatchObject({ code: '23505', constraint: 'estimate_revisions_project_id_rev_number_key' })
  })

  it('自社の見積履歴の project_id を他社の案件へ直接 UPDATE できる', async () => {
    const id = await newRev(COMPANY_A, PROJECT_A, 90)
    const r = await asUser(userA, USER_A, () => userA.query('UPDATE estimate_revisions SET project_id = $1 WHERE id = $2', [PROJECT_B, id]))
    expect(r.rowCount).toBe(1)
    reproduced.push(id)
    expect((await revOf(id))?.project_id).toBe(PROJECT_B)
  })

  it('service_role は company_id = NULL のまま他社の案件に紐付けられ、案件なしの行も作れる', async () => {
    const { rows: r1 } = await asUser(userA, null, () => insertRev(userA, null, PROJECT_B, 91), 'service_role')
    const { rows: r2 } = await asUser(userA, null, () => insertRev(userA, COMPANY_A, null, 92), 'service_role')
    reproduced.push(r1[0].id, r2[0].id)
    expect(await revOf(r1[0].id)).toMatchObject({ company_id: null, project_id: PROJECT_B })
    expect(await revOf(r2[0].id)).toMatchObject({ company_id: COMPANY_A, project_id: null })
  })
})

// ── 2. 適用 ─────────────────────────────────────────────────

describe('migration の適用', () => {
  it('食い違い・NULL の既存行があれば、まとめて 1 つのメッセージで出して何も変えずに止まる（補正はしない）', async () => {
    const before = [await allConstraints(admin), await nullability(admin), await revisions(admin)]
    const e = await pgError(applyMigration(admin))
    expect(e.message).toBe('estimate-revisions-project-company precondition failed: mismatched=2 orphan=0 null_project=1 null_company=1')
    expect([await allConstraints(admin), await nullability(admin), await revisions(admin)]).toEqual(before)
  })

  it('表が無ければ（本番で直接作られた表が無い DB）、制約を省略せずにエラーで止まる', async () => {
    await server.createDatabase('erpc_missing')
    const c = await server.connect('erpc_missing')
    await applyFullSchema(c, { skip: [MIGRATION] })
    await c.query('DROP TABLE estimate_revisions')
    const e = await pgError((async () => {
      await c.query('BEGIN')
      try { await c.query(readMigration(MIGRATION)); await c.query('COMMIT') } catch (err) { await c.query('ROLLBACK'); throw err }
    })())
    expect(e.message).toMatch(/^estimate-revisions-project-company precondition failed: table public\.estimate_revisions does not exist/)
    await c.end()
  })

  it('既存の project_id の外部キーが CASCADE でなければ止まる', async () => {
    await server.createDatabase('erpc_ondelete')
    const c = await server.connect('erpc_ondelete')
    await applyFullSchema(c, { skip: [MIGRATION] })
    await c.query(`ALTER TABLE estimate_revisions DROP CONSTRAINT estimate_revisions_project_id_fkey,
                   ADD CONSTRAINT estimate_revisions_project_id_fkey FOREIGN KEY (project_id) REFERENCES projects(id)`)
    const e = await pgError((async () => {
      await c.query('BEGIN')
      try { await c.query(readMigration(MIGRATION)); await c.query('COMMIT') } catch (err) { await c.query('ROLLBACK'); throw err }
    })())
    expect(e.message).toBe('estimate-revisions-project-company precondition failed: existing project_id fkey on delete is {a} (expected c)')
    await c.end()
  })

  let constraintsBefore: Awaited<ReturnType<typeof allConstraints>>
  let policiesBefore: unknown[]
  let privilegesBefore: unknown[]
  let revisionsBefore: unknown[]

  it('食い違いを解消すると適用でき、増えるのは複合外部キー 1 つと NOT NULL だけ（既存の見積履歴・RLS・権限は変わらない）', async () => {
    await admin.query('DELETE FROM estimate_revisions WHERE id = ANY($1)', [reproduced])
    constraintsBefore = await allConstraints(admin)
    policiesBefore = await policies(admin)
    privilegesBefore = await tablePrivileges(admin)
    revisionsBefore = await revisions(admin)

    await applyMigration(admin)

    const after = await allConstraints(admin)
    expect(after.filter(c => c.conname !== FKEY)).toEqual(constraintsBefore)
    expect(after.find(c => c.conname === FKEY)).toEqual({
      tbl: 'estimate_revisions', conname: FKEY, convalidated: true,
      def: 'FOREIGN KEY (project_id, company_id) REFERENCES projects(id, company_id) ON DELETE CASCADE',
    })
    expect(await nullability(admin)).toEqual({ company_id: 'NO', project_id: 'NO' })
    expect(await policies(admin)).toEqual(policiesBefore)
    expect(await tablePrivileges(admin)).toEqual(privilegesBefore)
    expect(await revisions(admin)).toEqual(revisionsBefore)
    expect(revisionsBefore).toHaveLength(3)
  })

  it('再適用してもエラーにならず、何も増えない', async () => {
    const before = [await allConstraints(admin), await nullability(admin)]
    await applyMigration(admin)
    expect([await allConstraints(admin), await nullability(admin)]).toEqual(before)
  })
})

// ── 3. 適用後 ───────────────────────────────────────────────

describe('適用後: 他社の案件は指定できず、正常な操作は変わらない', () => {
  it('自社の案件への見積履歴の登録・更新はできる', async () => {
    const { rows } = await asUser(userA, USER_A, () => insertRev(userA, COMPANY_A, PROJECT_A, 2, '第2版'))
    const id = rows[0].id
    const r = await asUser(userA, USER_A, () =>
      userA.query("UPDATE estimate_revisions SET label = '第2版（修正）', rev_number = 3 WHERE id = $1", [id]))
    expect(r.rowCount).toBe(1)
    expect(await revOf(id)).toMatchObject({ company_id: COMPANY_A, project_id: PROJECT_A, rev_number: 3, label: '第2版（修正）' })
    // 同じ会社の別の案件への付け替えも従来どおりできる
    const r2 = await asUser(userA, USER_A, () =>
      userA.query('UPDATE estimate_revisions SET project_id = $1, rev_number = 9 WHERE id = $2', [PROJECT_A2, id]))
    expect(r2.rowCount).toBe(1)
    await admin.query('DELETE FROM estimate_revisions WHERE id = $1', [id])
  })

  it('他社の案件への登録は拒否される（authenticated・service_role とも 23503）', async () => {
    for (const [role, user] of [['authenticated', USER_A], ['service_role', null]] as const) {
      const e = await pgError(asUser(userA, user, () => insertRev(userA, COMPANY_A, PROJECT_B, 50), role))
      expect(e).toMatchObject({ code: '23503', constraint: FKEY })
    }
  })

  it('自社の見積履歴を他社の案件へ付け替えることは拒否される', async () => {
    const e = await pgError(asUser(userA, USER_A, () =>
      userA.query('UPDATE estimate_revisions SET project_id = $1, rev_number = 51 WHERE id = $2', [PROJECT_B, REV_A1])))
    expect(e).toMatchObject({ code: '23503', constraint: FKEY })
    const e2 = await pgError(asUser(userA, null, () =>
      userA.query('UPDATE estimate_revisions SET project_id = $1, rev_number = 51 WHERE id = $2', [PROJECT_B, REV_A1]), 'service_role'))
    expect(e2).toMatchObject({ code: '23503', constraint: FKEY })
    expect(await revOf(REV_A1)).toMatchObject({ project_id: PROJECT_A, rev_number: 1 })
  })

  it('NULL で制約を回避できない（company_id・project_id のどちらが NULL でも 23502）', async () => {
    for (const [co, pj] of [[null, PROJECT_B], [COMPANY_A, null], [null, null]] as const) {
      const e = await pgError(asUser(userA, null, () => insertRev(userA, co, pj, 60), 'service_role'))
      expect(e.code).toBe('23502')
    }
    const e = await pgError(asUser(userA, null, () =>
      userA.query('UPDATE estimate_revisions SET company_id = NULL, project_id = $1 WHERE id = $2', [PROJECT_B, REV_A1]), 'service_role'))
    expect(e.code).toBe('23502')
  })

  it('他社の見積履歴は閲覧・更新・削除できない（0 行）。会社 ID の付け替えも RLS で拒否', async () => {
    const r = await asUser(userA, USER_A, async () => [
      (await userA.query('SELECT id FROM estimate_revisions WHERE id = $1', [REV_B1])).rowCount,
      (await userA.query("UPDATE estimate_revisions SET label = '改ざん' WHERE id = $1", [REV_B1])).rowCount,
      (await userA.query('DELETE FROM estimate_revisions WHERE id = $1', [REV_B1])).rowCount,
    ])
    expect(r).toEqual([0, 0, 0])
    const e = await pgError(asUser(userA, USER_A, () =>
      userA.query('UPDATE estimate_revisions SET company_id = $1 WHERE id = $2', [COMPANY_B, REV_A1])))
    expect(e.code).toBe('42501')
    expect(await revOf(REV_B1)).toMatchObject({ company_id: COMPANY_B, project_id: PROJECT_B, label: 'テスト' })
  })

  it('版番号の一意制約は維持される（同じ案件で同じ版番号は 23505）。他社が先に版番号を埋めることはもうできない', async () => {
    const e = await pgError(asUser(userA, USER_A, () => insertRev(userA, COMPANY_A, PROJECT_A, 1)))
    expect(e).toMatchObject({ code: '23505', constraint: 'estimate_revisions_project_id_rev_number_key' })
    const { rows } = await asUser(userB, USER_B, () => insertRev(userB, COMPANY_B, PROJECT_B, 2))
    expect(await revOf(rows[0].id)).toMatchObject({ company_id: COMPANY_B, project_id: PROJECT_B, rev_number: 2 })
  })

  it('案件を削除すると、その案件の見積履歴も従来どおり削除される（CASCADE）', async () => {
    expect(await revOf(REV_A2_1)).toBeDefined()
    await admin.query('DELETE FROM projects WHERE id = $1', [PROJECT_A2])
    expect(await revOf(REV_A2_1)).toBeUndefined()
    expect(await revOf(REV_A1)).toBeDefined()
  })

  it('見積履歴がある案件の会社は変更できない（アプリに変更する経路は無い）', async () => {
    const e = await pgError(admin.query('UPDATE projects SET company_id = $1 WHERE id = $2', [COMPANY_B, PROJECT_A]))
    expect(e.code).toBe('23503')
  })
})

// ── 4. SQL Editor 用スクリプト ──────────────────────────────

describe('SQL Editor 用スクリプト（docs/db/estimate-revisions-project-company-*.sql）', () => {
  const APPLY = readFileSync('docs/db/estimate-revisions-project-company-sql-editor-apply.sql', 'utf8')
  const ROLLBACK = readFileSync('docs/db/estimate-revisions-project-company-sql-editor-rollback.sql', 'utf8')
  const PRECHECK = readFileSync('docs/db/estimate-revisions-project-company-precheck.sql', 'utf8')
  const VERIFY = readFileSync('docs/db/estimate-revisions-project-company-verify.sql', 'utf8')
  const MIGRATION_SQL = readMigration(MIGRATION)
  let n = 0

  /** migration 未適用・履歴の表あり（本番の SQL Editor 適用前と同じ状態）・正常な見積履歴 2 件の DB */
  async function editorDb() {
    const name = `erpc_editor_${++n}`
    await server.createDatabase(name)
    const c = await server.connect(name)
    await applyFullSchema(c, { skip: [MIGRATION] })
    await seed(c)
    const pa = await newProject(c, COMPANY_A)
    const pb = await newProject(c, COMPANY_B)
    await insertRev(c, COMPANY_A, pa, 1)
    await insertRev(c, COMPANY_B, pb, 1)
    await c.query(`CREATE SCHEMA supabase_migrations;
      CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text);
      INSERT INTO supabase_migrations.schema_migrations (version) VALUES ('20261013000002'), ('20261122000001');`)
    return c
  }
  /** 全文を 1 回で流す（SQL Editor と同じ）。失敗したら ROLLBACK して投げる。最後の SELECT の行を返す */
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
      (SELECT count(*)::int FROM supabase_migrations.schema_migrations WHERE version = '20261219000001') AS history_rows,
      (SELECT count(*)::int FROM pg_constraint WHERE conname = '${FKEY}') AS fkey_rows,
      (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'estimate_revisions'
        AND column_name IN ('project_id', 'company_id') AND is_nullable = 'NO') AS not_null_columns,
      (SELECT count(*)::int FROM estimate_revisions) AS revisions`)).rows[0]
  const APPLIED = [{ history_rows: '1', fkey_rows: '1', not_null_columns: '2', mismatched: '0' }]

  it('適用スクリプトの migration 本体は migration ファイルと 1 文字も違わない', () => {
    const start = APPLY.indexOf('-- >>> MIGRATION BODY\n')
    const end = APPLY.lastIndexOf('-- <<< MIGRATION BODY')
    expect(start).toBeGreaterThan(0)
    expect(APPLY.slice(start + '-- >>> MIGRATION BODY\n'.length, end)).toBe(MIGRATION_SQL)
  })

  it('precheck → apply → verify: 制約 1 つ・NOT NULL・履歴 1 行が増え、見積履歴は変わらない', async () => {
    const c = await editorDb()
    const rowsBefore = await revisions(c)
    const pre = await c.query(PRECHECK) as unknown as Array<{ rows: Record<string, unknown>[] }>
    expect(pre[0].rows.map(r => r.version)).toEqual(['20261013000002'])
    expect(pre[1].rows).toEqual([
      { column_name: 'company_id', data_type: 'uuid', is_nullable: 'YES' },
      { column_name: 'project_id', data_type: 'uuid', is_nullable: 'YES' },
    ])
    expect(pre[2].rows.map(r => r.conname)).toEqual(['estimate_revisions_company_id_fkey', 'estimate_revisions_pkey',
      'estimate_revisions_project_id_fkey', 'estimate_revisions_project_id_rev_number_key'])
    expect(pre[3].rows.map(r => r.def)).toEqual(['UNIQUE (id, company_id)'])
    expect(pre[4].rows).toEqual([{ total_rows: '2', mismatched: '0', orphan: '0', null_project: '0', null_company: '0' }])

    expect(await run(c, APPLY)).toEqual(APPLIED)
    expect(await state(c)).toEqual({ history_rows: 1, fkey_rows: 1, not_null_columns: 2, revisions: 2 })
    expect((await c.query(`SELECT name FROM supabase_migrations.schema_migrations WHERE version = '20261219000001'`)).rows[0].name)
      .toBe('enforce_estimate_revisions_project_company_match')
    expect(await revisions(c)).toEqual(rowsBefore)

    const v = await c.query(VERIFY) as unknown as Array<{ rows: Record<string, unknown>[] }>
    expect(v[0].rows).toEqual([{ version: '20261219000001', name: 'enforce_estimate_revisions_project_company_match' }])
    expect(v[1].rows.find(r => r.conname === FKEY)).toEqual({ conname: FKEY, convalidated: true,
      def: 'FOREIGN KEY (project_id, company_id) REFERENCES projects(id, company_id) ON DELETE CASCADE' })
    expect(v[1].rows).toHaveLength(5)
    expect(v[2].rows).toEqual([{ column_name: 'company_id', is_nullable: 'NO' }, { column_name: 'project_id', is_nullable: 'NO' }])
    expect(v[3].rows).toEqual([{ total_rows: '2', mismatched: '0' }])
    await c.end()
  })

  it('食い違う行があれば apply は止まり、何も変えない', async () => {
    const c = await editorDb()
    const pb = (await c.query('SELECT id FROM projects WHERE company_id = $1', [COMPANY_B])).rows[0].id
    await insertRev(c, COMPANY_A, pb, 7)
    await expect(run(c, APPLY)).rejects.toThrow('estimate-revisions-project-company precondition failed: mismatched=1 orphan=0 null_project=0 null_company=0')
    expect(await state(c)).toEqual({ history_rows: 0, fkey_rows: 0, not_null_columns: 0, revisions: 3 })
    await c.end()
  })

  it('二度目の apply は履歴で止まり、何も変えない（SQL Editor の二重適用を防ぐ）', async () => {
    const c = await editorDb()
    await run(c, APPLY)
    await expect(run(c, APPLY)).rejects.toThrow(/already recorded/)
    expect(await state(c)).toEqual({ history_rows: 1, fkey_rows: 1, not_null_columns: 2, revisions: 2 })
    await c.end()
  })

  it('履歴が無いのに制約がある（migration を手で流した等）なら apply は止まる', async () => {
    const c = await editorDb()
    await c.query('BEGIN'); await c.query(MIGRATION_SQL); await c.query('COMMIT')
    await expect(run(c, APPLY)).rejects.toThrow(/history is missing/)
    expect(await state(c)).toEqual({ history_rows: 0, fkey_rows: 1, not_null_columns: 2, revisions: 2 })
    await c.end()
  })

  it('rollback: 制約・NOT NULL・履歴の 1 行だけを戻す（見積履歴は残る）。二度目はガードで止まり、適用し直せる', async () => {
    const c = await editorDb()
    const constraintsBefore = await allConstraints(c)
    const rowsBefore = await revisions(c)
    await run(c, APPLY)
    expect(await run(c, ROLLBACK)).toEqual([{ history_rows: '0', fkey_rows: '0', nullable_columns: '2' }])
    expect(await allConstraints(c)).toEqual(constraintsBefore)
    expect(await revisions(c)).toEqual(rowsBefore)
    expect((await c.query('SELECT version FROM supabase_migrations.schema_migrations ORDER BY version')).rows.map(r => r.version))
      .toEqual(['20261013000002', '20261122000001'])
    await expect(run(c, ROLLBACK)).rejects.toThrow(/nothing to roll back/)
    expect(await run(c, APPLY)).toEqual(APPLIED)
    await c.end()
  })

  it('estimate_revisions を使っているトランザクションがあれば、5 秒でロック待ちを諦めて全体を取り消す（55P03）', async () => {
    const c = await editorDb()
    const name = (await c.query('SELECT current_database() AS d')).rows[0].d as string
    const other = await server.connect(name)
    await other.query('BEGIN')
    await other.query('LOCK TABLE estimate_revisions IN ACCESS SHARE MODE')
    await expect(run(c, APPLY)).rejects.toMatchObject({ code: '55P03' })
    await other.query('ROLLBACK')
    expect(await state(c)).toEqual({ history_rows: 0, fkey_rows: 0, not_null_columns: 0, revisions: 2 })
    expect(await run(c, APPLY)).toEqual(APPLIED)
    await other.end(); await c.end()
  }, 30_000)
})
