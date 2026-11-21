import { NextRequest, NextResponse } from 'next/server'
import { getServerClient } from '@/lib/supabase/server'
import { calculateSellingPrice, DEFAULT_MARKUP_RATE } from '@/lib/estimate/pricing'
import { isActiveProject, isActiveGroupInProject, isSortOrder } from '@/lib/estimate/ownership'
import { insertImportRowsIdempotent, isDefiniteDbError, validateImportRequestIds, type ImportInsertRow } from '@/lib/estimate/import-idempotency'

type ImportItem = {
  name: string
  quantity: number | null
  unit: string | null
  cost_price: number | null
  selling_price?: number | null
  /** 元見積書の備考（社内メモとして保存する） */
  internal_memo?: string | null
  /** @deprecated 旧クライアント互換。受け取っても社内メモとして扱う（お客様向け備考には入れない） */
  memo?: string | null
  vendor_name?: string | null
  /** 取り込み候補 1 行の登録 ID（UUID）。再送では同じ ID を送る。全行に付けるか、全行に付けない（旧クライアント） */
  import_request_id?: string | null
}

type RequestBody = {
  project_id: string
  group_id?: string | null
  sort_order?: number       // 挿入位置を指定する場合に渡す（省略時は末尾）
  items: ImportItem[]
}

/**
 * 登録後に返す列（見積エディタの loadItems と同じ列）。画面はこの値で明細を表示し、全件を読み直さない。
 * internal_memo は insert に含めているので、insert が成功していれば列は存在する
 */
const RETURN_COLUMNS = 'id,name,category,quantity,unit,selling_price,amount,retail_price,cost_price,vendor_name,group_id,sort_order,source,line_event_id,memo,row_type,selling_price_mode,markup_rate_override,internal_memo'

/** 1 回で取り込める行数の上限（見積書 10 枚 × 明細 150 行を超えない） */
const MAX_IMPORT_ITEMS = 1500

const isNumOrNull = (v: unknown) => v == null || (typeof v === 'number' && Number.isFinite(v))
const isStrOrNull = (v: unknown) => v == null || typeof v === 'string'

/**
 * 取り込む行の形を確かめる。数値の欄に文字列・NaN・Infinity が入ると、DB で失敗するか
 * 売価の計算（cost_price × 掛け率）が壊れるため、保存前に断る。問題なければ null
 */
function validateImportItems(items: unknown[]): string | null {
  if (items.length > MAX_IMPORT_ITEMS) return `一度に取り込めるのは ${MAX_IMPORT_ITEMS} 行までです`
  for (const raw of items) {
    const it = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null
    if (!it || typeof it.name !== 'string' || it.name.trim() === '') return '品名のない行は取り込めません'
    if (!isNumOrNull(it.quantity) || !isNumOrNull(it.cost_price) || !isNumOrNull(it.selling_price)) {
      return '数量・単価は数値で入力してください'
    }
    if ((it.cost_price as number | null) != null && (it.cost_price as number) < 0) return '原価の単価にマイナスは取り込めません'
    if (!isStrOrNull(it.unit) || !isStrOrNull(it.internal_memo) || !isStrOrNull(it.memo) || !isStrOrNull(it.vendor_name)) {
      return '取り込む行の形式が正しくありません'
    }
  }
  return null
}

// POST /api/estimate-items/import
// 仕入れ見積書からインポートした項目を estimate_items に追加する。
// line_event_id 不要・source='import'。
//
// 元見積書の備考欄には見積No.・社内管理番号・担当者メモなど、お客様に見せない情報が含まれるため、
// 取込時の備考は必ず internal_memo（社内メモ）に保存し、memo（お客様向け備考）には書き込まない。
//
// 登録 ID（import_request_id）が付いていれば、同じ ID の明細はもう一度入れずに保存済みの明細を返す
// （lib/estimate/import-idempotency.ts）。列が無い DB（migration 未適用）では従来どおり登録する。
//
// エラー応答の約束: 4xx はすべて 1 件も登録していない。5xx は not_saved: true のときだけ 1 件も登録していない
// （Supabase との通信が途切れたときはコミット済みのことがあるので false）。1 件でも登録したらエラーを返さない。
export async function POST(request: NextRequest) {
  // INSERT を送ったか（送った後の想定外の例外は、登録されたか分からない）
  let insertSent = false
  try {
    const body = (await request.json()) as RequestBody
    const { project_id, group_id, sort_order: requestedSortOrder, items } = body

    if (!project_id || !Array.isArray(items) || !items.length) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 })
    }
    const invalid = validateImportItems(items)
    if (invalid) return NextResponse.json({ error: invalid }, { status: 400 })
    const requestIds = validateImportRequestIds(items)
    if ('error' in requestIds) return NextResponse.json({ error: requestIds.error }, { status: 400 })
    if (requestedSortOrder !== undefined && !isSortOrder(requestedSortOrder)) {
      return NextResponse.json({ error: '挿入位置が正しくありません' }, { status: 400 })
    }

    const supabase = await getServerClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { data: membership } = await supabase
      .from('company_members')
      .select('company_id')
      .eq('user_id', user.id)
      .single()
    if (!membership) return NextResponse.json({ error: 'No company membership' }, { status: 403 })

    const company_id = membership.company_id

    // 保存先の所有確認（lib/estimate/ownership.ts）。存在しない・他社・削除済みは同じエラーを返す
    if (!(await isActiveProject(supabase, project_id, company_id))) {
      return NextResponse.json({ error: 'Project not found' }, { status: 404 })
    }
    // group_id = null は未分類として扱う（従来どおり）
    if (group_id != null && !(await isActiveGroupInProject(supabase, group_id, project_id, company_id))) {
      return NextResponse.json({ error: 'Group not found' }, { status: 404 })
    }

    // 案件掛け率を取得（column 未存在 / RLS ブロック時は DEFAULT_MARKUP_RATE にフォールバック）
    const { data: projectData } = await supabase
      .from('projects')
      .select('markup_rate')
      .eq('id', project_id)
      .single()
    const rawRate = (projectData as { markup_rate?: number | null } | null)?.markup_rate
    const markupRate: number = rawRate != null && rawRate > 0 ? rawRate : DEFAULT_MARKUP_RATE

    // 挿入位置を決定: sort_order が指定されていればそれを使う。なければ末尾に追加。
    let baseOrder: number
    if (requestedSortOrder !== undefined) {
      baseOrder = requestedSortOrder
    } else {
      const baseQ = supabase
        .from('estimate_items')
        .select('sort_order')
        .eq('project_id', project_id)
        .is('deleted_at', null)
      const { data: maxRow } = await (
        group_id ? baseQ.eq('group_id', group_id) : baseQ
      ).order('sort_order', { ascending: false }).limit(1).single()
      baseOrder = (maxRow?.sort_order ?? -1) + 1
    }

    const rows = items.map((item, i): Omit<ImportInsertRow, 'import_request_id'> => {
      const costPrice  = item.cost_price ?? null
      const rawSelling = item.selling_price ?? null
      // 売価モード決定:
      //   インポート元に selling_price が存在すれば MANUAL（仕入元価格を維持）
      //   selling_price なし / 0 → AUTO（案件掛け率で計算）
      let sellingPrice: number | null
      let sellingPriceMode: 'auto' | 'manual'
      if (rawSelling != null && rawSelling !== 0) {
        sellingPrice     = rawSelling
        sellingPriceMode = 'manual'
      } else if (costPrice != null && costPrice > 0) {
        sellingPrice     = calculateSellingPrice(costPrice, markupRate)
        sellingPriceMode = 'auto'
      } else {
        sellingPrice     = rawSelling
        sellingPriceMode = 'auto'
      }
      return {
        project_id,
        company_id,
        group_id:           group_id ?? null,
        name:               item.name.trim(),
        unit:               item.unit ?? '式',
        quantity:           item.quantity ?? 1,
        cost_price:         costPrice,
        selling_price:      sellingPrice,
        selling_price_mode: sellingPriceMode,
        // お客様向け備考（memo）は空のまま。取込元の備考は社内メモへ（安全側）
        internal_memo:      (item.internal_memo ?? item.memo)?.trim() || null,
        vendor_name:        item.vendor_name ?? null,
        source:             'import' as const,
        sort_order:         baseOrder + i,
      }
    })

    // ── 登録 ID 付き：同じ ID の明細は 1 行だけにする ──
    if (requestIds.ids) {
      const ids = requestIds.ids
      insertSent = true
      // Supabase クライアントの型は深く、構造的な型への代入で型推論が止まるので、使う部分の型として渡す
      const client = supabase as unknown as Parameters<typeof insertImportRowsIdempotent>[0]
      const r = await insertImportRowsIdempotent(client, company_id, rows.map((row, i) => ({ ...row, import_request_id: ids[i] })), RETURN_COLUMNS)
      if (r.kind === 'ok') {
        return NextResponse.json({ created: r.created, replayed: r.replayed, replayed_request_ids: r.replayedIds, idempotent: true, items: r.items })
      }
      if (r.kind === 'error') {
        if (r.status >= 500) console.error('[estimate-items/import] idempotent insert error:', r.body.error)
        return NextResponse.json(r.body, { status: r.status })
      }
      // 'unavailable'（import_request_id 列が無い＝migration 未適用）。1 件も登録していないので、従来どおり登録する
      console.warn('[estimate-items/import] import_request_id 列が無いため、登録 ID なしで登録します（migration 未適用）')
      insertSent = false
    }

    insertSent = true
    const { data: saved, error } = await supabase.from('estimate_items').insert(rows).select(RETURN_COLUMNS)
    if (error) {
      console.error('[estimate-items/import] insert error:', error.message)
      // 42703 = undefined_column（internal_memo の migration 未適用）。備考をお客様向けへ回避させず、取込自体を止める
      if (error.code === '42703') {
        return NextResponse.json({ error: '社内メモ欄のデータベース更新が未適用のため取り込めません。管理者に連絡してください。', not_saved: true }, { status: 500 })
      }
      // コードのあるエラーは DB が断った（insert は 1 文なので 1 件も入っていない）。
      // コードのないエラーは Supabase との通信の失敗など、コミット済みのことがある
      if (!isDefiniteDbError(error)) {
        return NextResponse.json({ error: 'データベースとの通信が途切れました。登録されたか確かめてください', not_saved: false }, { status: 503 })
      }
      return NextResponse.json({ error: error.message, not_saved: true }, { status: 500 })
    }

    // created は従来どおり。items は DB が確定した値（ID・売価・金額・並び順など）。
    // RLS などで返らなかった場合は items を付けない（画面は従来どおり読み直す）
    const savedItems = Array.isArray(saved) && saved.length === rows.length ? saved : undefined
    return NextResponse.json({ created: rows.length, idempotent: false, ...(savedItems ? { items: savedItems } : {}) })
  } catch (err) {
    console.error('[estimate-items/import] unexpected error:', err)
    return NextResponse.json({ error: 'Internal server error', not_saved: !insertSent }, { status: 500 })
  }
}
