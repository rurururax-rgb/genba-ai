/**
 * 工程表タイムラインの表示用ヘルパー（純粋関数のみ。日程計算・ドラッグ座標には関与しない）。
 *
 * - 工種（schedule_items.category）ごとのバー配色
 * - バーの幅に応じて、バー内に出す文字（工程名・業者名・メモ）を決める
 * - 16 進の色に透明度を付ける（休業日セルのバー背景用）
 */

export type BarPalette = {
  /** バーの背景 */
  bg:     string
  /** バーの枠線 */
  border: string
  /** バー内の文字 */
  text:   string
  /** 左端の帯・凡例の色見本 */
  accent: string
}

/** 工程の工種（ScheduleTab の選択肢と同じ並び） */
export const SCHEDULE_CATEGORIES = ['大工', '電気', '設備', 'クロス', '塗装', '左官', '外構', '解体', '基礎', 'その他'] as const

/**
 * 工種ごとの配色。現場で長時間見ても疲れないよう背景は淡く、文字は濃くしてコントラストを確保する。
 * 赤系は「遅延」の表示に使うため、工種の色には使わない。
 */
const CATEGORY_PALETTES: Record<string, BarPalette> = {
  '大工':   { bg: '#F3E6D6', border: '#C69C72', text: '#5B3A1E', accent: '#A9784B' },  // 木材の茶
  '電気':   { bg: '#FEF6C7', border: '#E0B400', text: '#5C4300', accent: '#D4A900' },  // 黄
  '設備':   { bg: '#DCEBFE', border: '#6AA5F2', text: '#173A7A', accent: '#3B82F6' },  // 水の青
  'クロス': { bg: '#FBE7F3', border: '#E58BC0', text: '#7A1E52', accent: '#DB5FA6' },  // ピンク
  '塗装':   { bg: '#ECE8FD', border: '#A594F5', text: '#3F2A8C', accent: '#8B74F0' },  // 紫
  '左官':   { bg: '#ECE8E3', border: '#A99B8E', text: '#43372D', accent: '#8C7C6D' },  // 土・グレージュ
  '外構':   { bg: '#DDF6E4', border: '#5CC27F', text: '#14532D', accent: '#2FA75A' },  // 緑
  '解体':   { bg: '#FFEBD6', border: '#F29A4A', text: '#7A3410', accent: '#EA7A22' },  // 橙
  '基礎':   { bg: '#D5F5F0', border: '#3DBFAE', text: '#134E48', accent: '#1FA393' },  // コンクリートの青緑
}

/** 未分類・未知の工種・「その他」の色（落ち着いた灰青） */
export const DEFAULT_PALETTE: BarPalette = { bg: '#EEF2F7', border: '#A9B6C8', text: '#26364D', accent: '#7D8DA6' }

/** AI 工程案（未採用）の色。点線の枠と合わせて、登録済みの工程と見分ける */
export const DRAFT_PALETTE: BarPalette = { bg: '#F0F9FF', border: '#38BDF8', text: '#075985', accent: '#0EA5E9' }

/** 遅延の強調色 */
export const DELAYED_COLOR = '#DC2626'

/**
 * 工種名からバーの配色を決める。完全一致を優先し、次に「電気工事」「設備配管」のように工種名を含むものを探す。
 * 空・未知の工種は DEFAULT_PALETTE。
 */
export function getCategoryPalette(category: string | null | undefined): BarPalette {
  const key = normalizeCategory(category)
  return key !== null ? CATEGORY_PALETTES[key] : DEFAULT_PALETTE
}

/** 配色の決まる工種名（既知の工種に当てはまらなければ null） */
export function normalizeCategory(category: string | null | undefined): string | null {
  const c = (category ?? '').trim()
  if (!c) return null
  // 自身のプロパティだけを見る（'constructor'・'__proto__'・'toString' などの継承プロパティを工種と誤認しない）
  if (Object.hasOwn(CATEGORY_PALETTES, c)) return c
  for (const key of Object.keys(CATEGORY_PALETTES)) {
    if (c.includes(key)) return key
  }
  return null
}

/**
 * #RGB / #RRGGBB に透明度を付けた rgba() を返す。解釈できない文字列はそのまま返す
 * （以前は '#EFF6FF' から '#' を外しただけの 'EFF6FF' という不正な色になり、休業日セルでバーの背景が消えていた）。
 */
export function withAlpha(color: string, alpha: number): string {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())
  if (!m) return color
  const hex = m[1].length === 3 ? m[1].split('').map(ch => ch + ch).join('') : m[1]
  const r = parseInt(hex.slice(0, 2), 16)
  const g = parseInt(hex.slice(2, 4), 16)
  const b = parseInt(hex.slice(4, 6), 16)
  const a = Math.min(1, Math.max(0, alpha))
  return `rgba(${r}, ${g}, ${b}, ${a})`
}

// ── バー内の文字 ───────────────────────────────────────────────

/** バー内の左右の余白（リサイズ用のつまみ 7px を避ける） */
export const BAR_LABEL_PADDING_LEFT  = 10
export const BAR_LABEL_PADDING_RIGHT = 9
/** 工程名を出す最小の文字幅（これ未満は ⚠ などの記号だけ） */
export const MIN_NAME_WIDTH   = 22
/** 2 行目（業者名・メモ）を出す最小の文字幅。半日（30px）のバーには出さず、1 日（60px）のバーから出す */
export const MIN_DETAIL_WIDTH = 40
/** メモを出す最小の文字幅（おおむね 2 日分以上） */
export const MIN_MEMO_WIDTH   = 100
/** バー内に出すメモの最大文字数（全文はツールチップ・編集画面で確認する） */
export const MEMO_MAX_CHARS   = 40

export type BarLabelPlan = {
  /** 文字に使える幅（px） */
  widthPx:    number
  showName:   boolean
  showVendor: boolean
  showMemo:   boolean
  /** バー内に出すメモ（1 行・短縮済み）。出さないときは null */
  memo:       string | null
}

/**
 * バーの表示幅から、バー内に出す内容を決める。
 * 幅が足りない項目は出さない（隣の工程や日付欄にはみ出さないよう、呼び出し側でも overflow: hidden で切る）。
 * 業者名もメモも無いときは 2 行目を作らない。
 */
export function planBarLabel(totalWidthPx: number, vendorName: string | null | undefined, memo: string | null | undefined): BarLabelPlan {
  const widthPx = Math.max(0, totalWidthPx - BAR_LABEL_PADDING_LEFT - BAR_LABEL_PADDING_RIGHT)
  const vendor = (vendorName ?? '').trim()
  const shortMemo = shortenMemo(memo)
  const showName   = widthPx >= MIN_NAME_WIDTH
  const showVendor = widthPx >= MIN_DETAIL_WIDTH && vendor.length > 0
  const showMemo   = widthPx >= MIN_MEMO_WIDTH && shortMemo !== null
  return { widthPx, showName, showVendor, showMemo, memo: showMemo ? shortMemo : null }
}

/** メモの最初の 1 行を、最大 MEMO_MAX_CHARS 文字に短くする（空なら null） */
export function shortenMemo(memo: string | null | undefined): string | null {
  const firstLine = (memo ?? '').split(/\r?\n/).map(s => s.trim()).find(s => s.length > 0)
  if (!firstLine) return null
  const chars = Array.from(firstLine)
  if (chars.length > MEMO_MAX_CHARS) return chars.slice(0, MEMO_MAX_CHARS).join('') + '…'
  // 2 行目以降があるときは続きがあることを示す
  return (memo ?? '').trim() !== firstLine ? `${firstLine}…` : firstLine
}

/** バーのツールチップ（全文）。空の項目は省く */
export function buildBarTooltip(parts: {
  name: string
  isDraft?: boolean
  category?: string | null
  vendorName?: string | null
  statusLabel?: string | null
  start?: string | null
  end?: string | null
  memo?: string | null
  conflicted?: boolean
  /** 休業日にかかる工程の説明（例: 休業日のみ） */
  note?: string | null
}): string {
  const lines: string[] = []
  lines.push(`${parts.isDraft ? '[AI案] ' : ''}${parts.name}`)
  lines.push(`業者: ${(parts.vendorName ?? '').trim() || '業者未定'}`)
  if (parts.category?.trim()) lines.push(`工種: ${parts.category.trim()}`)
  if (parts.statusLabel) lines.push(`状態: ${parts.statusLabel}`)
  if (parts.start && parts.end) lines.push(`期間: ${parts.start} 〜 ${parts.end}`)
  if (parts.conflicted) lines.push('⚠ 同じ業者の工程と日程が重なっています')
  if (parts.note) lines.push(`休業日: ${parts.note}（バーをドラッグして稼働日へ移動できます）`)
  if (parts.memo?.trim()) lines.push(`メモ: ${parts.memo.trim()}`)
  return lines.join('\n')
}
