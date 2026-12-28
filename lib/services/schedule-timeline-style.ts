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

// ── 利用者が指定するバーの色（schedule_items.bar_color） ───────────────
// NULL = 工種に合わせた自動の色。'#RRGGBB' = 指定した色。
// 表示の優先順位: 1. 有効な指定色 → 2. 工種の色 → 3. 未分類の既定色。
// 遅延の赤枠・休業日の斜線と橙・重複の ⚠・AI 工程案の点線は、指定色より優先して重ねる（ScheduleTimeline 側）。

/** 保存できるバーの色の形式（DB の CHECK 制約と同じ） */
export const BAR_COLOR_RE = /^#[0-9A-Fa-f]{6}$/

/** 有効な指定色か */
export function isValidBarColor(v: unknown): v is string {
  return typeof v === 'string' && BAR_COLOR_RE.test(v)
}

/**
 * API に送られた bar_color を確かめる。
 * - 省略（undefined）… 変更しない
 * - null … 自動の色に戻す
 * - '#RRGGBB'（大文字・小文字どちらも可）… 大文字にそろえて保存する
 * それ以外（'#FFF'・'red'・数値など）は不正
 */
export function parseBarColorInput(v: unknown): { ok: true; value: string | null | undefined } | { ok: false } {
  if (v === undefined) return { ok: true, value: undefined }
  if (v === null) return { ok: true, value: null }
  if (isValidBarColor(v)) return { ok: true, value: v.toUpperCase() }
  return { ok: false }
}

/** 選択肢の色（工種の色と既定色。既存の配色をそのまま使う） */
export const BAR_COLOR_PRESETS: Array<{ label: string; color: string }> = [
  ...Object.entries(CATEGORY_PALETTES).map(([label, p]) => ({ label, color: p.accent.toUpperCase() })),
  { label: 'グレー', color: DEFAULT_PALETTE.accent.toUpperCase() },
]

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
function rgbToHex([r, g, b]: [number, number, number]): string {
  return '#' + [r, g, b].map(x => Math.round(Math.min(255, Math.max(0, x))).toString(16).padStart(2, '0')).join('').toUpperCase()
}
/** a と b を混ぜる（t = b の割合） */
function mix(a: string, b: string, t: number): string {
  const x = hexToRgb(a), y = hexToRgb(b)
  return rgbToHex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t])
}
/** WCAG の相対輝度 */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map(v => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
/** WCAG のコントラスト比（1〜21） */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a), lb = relativeLuminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

/** バーの文字に必要なコントラスト比（WCAG AA の通常の文字） */
export const BAR_TEXT_MIN_CONTRAST = 4.5

const paletteCache = new Map<string, BarPalette>()

/**
 * 指定色からバーの配色を作る。工種の配色と同じく、背景は淡く・文字は濃くして読みやすくする。
 * - accent（左の帯・色見本）… 指定色そのもの（白に近い色は見えるように少し暗くする）
 * - bg … 指定色を白で薄めた色
 * - border … 指定色を少し薄めた色（白に近い色は少し暗くする）
 * - text … 指定色を黒に寄せ、背景とのコントラスト比が 4.5 以上になる色
 * 同じ色には同じオブジェクトを返す（工程表の行の描き直しを減らす memo の比較が参照で効くように）
 */
export function paletteFromColor(hex: string): BarPalette {
  const key = hex.toUpperCase()
  const cached = paletteCache.get(key)
  if (cached) return cached
  const light = relativeLuminance(key) > 0.7
  const bg = mix(key, '#FFFFFF', 0.82)
  const border = light ? mix(key, '#000000', 0.25) : mix(key, '#FFFFFF', 0.35)
  const accent = light ? mix(key, '#000000', 0.3) : key
  let text = mix(key, '#000000', 0.45)
  for (let t = 0.5; contrastRatio(text, bg) < BAR_TEXT_MIN_CONTRAST && t <= 1; t += 0.05) text = mix(key, '#000000', t)
  const palette = { bg, border, text, accent }
  paletteCache.set(key, palette)
  return palette
}

/** 工程のバーの配色（有効な指定色 → 工種の色 → 未分類の既定色） */
export function getBarPalette(category: string | null | undefined, barColor: string | null | undefined): BarPalette {
  return isValidBarColor(barColor) ? paletteFromColor(barColor) : getCategoryPalette(category)
}
