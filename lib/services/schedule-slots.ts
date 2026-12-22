/**
 * lib/services/schedule-slots.ts
 *
 * 工程表の日付・スロット計算ユーティリティ（純粋関数）
 *
 * "1 slot = 半日（AM or PM）" のモデルで統一する。
 */

// ── 型 ─────────────────────────────────────────────────────────

export type SchedulePeriod = 'am' | 'pm'

export type SlotInfo = {
  date:   string        // YYYY-MM-DD
  period: SchedulePeriod
}

export type ItemDates = {
  start_date:   string
  start_period: SchedulePeriod
  end_date:     string
  end_period:   SchedulePeriod
}

export type ScheduleCalendarOptions = {
  nonWorkingWeekdays: number[]   // 0=日, 1=月 … 6=土
  nonWorkingDates:    string[]   // 個別休業日 YYYY-MM-DD
  isHoliday?:         (date: string) => boolean
}

export const DEFAULT_CALENDAR: ScheduleCalendarOptions = {
  nonWorkingWeekdays: [0],   // 日曜のみ休業
  nonWorkingDates:    [],
}

// ── 日付算術（JST安全 — T12:00:00Z でずれを防ぐ） ────────────────

export function addDays(dateStr: string, n: number): string {
  const d = new Date(dateStr + 'T12:00:00Z')
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

export function dayDiff(a: string, b: string): number {
  const da = new Date(a + 'T12:00:00Z').getTime()
  const db = new Date(b + 'T12:00:00Z').getTime()
  return Math.round((da - db) / 86400000)
}

export function todayJST(): string {
  const jst = new Date(Date.now() + 9 * 3600 * 1000)
  return jst.toISOString().slice(0, 10)
}

export function formatDateShort(date: string): string {
  return date.slice(5).replace('-', '/')
}

export function formatSlotInfo(slot: SlotInfo): string {
  return `${formatDateShort(slot.date)} ${slot.period.toUpperCase()}`
}

// ── 稼働日判定 ──────────────────────────────────────────────────

export function isWorkingDay(date: string, options: ScheduleCalendarOptions): boolean {
  const dow = new Date(date + 'T12:00:00Z').getUTCDay()
  if (options.nonWorkingWeekdays.includes(dow)) return false
  if (options.nonWorkingDates.includes(date)) return false
  if (options.isHoliday?.(date)) return false
  return true
}

export function isWorkingSlot(slot: SlotInfo, options: ScheduleCalendarOptions): boolean {
  return isWorkingDay(slot.date, options)
}

// ── スロットナビゲーション ─────────────────────────────────────────

export function advanceOneSlot(slot: SlotInfo): SlotInfo {
  if (slot.period === 'am') return { date: slot.date,            period: 'pm' }
  return                          { date: addDays(slot.date, 1), period: 'am' }
}

export function decrementOneSlot(slot: SlotInfo): SlotInfo {
  if (slot.period === 'pm') return { date: slot.date,             period: 'am' }
  return                          { date: addDays(slot.date, -1), period: 'pm' }
}

export function nextWorkingSlot(
  start: SlotInfo,
  options: ScheduleCalendarOptions,
): SlotInfo {
  let s      = start
  let safety = 0
  while (!isWorkingSlot(s, options)) {
    s = advanceOneSlot(s)
    if (++safety > 56) break
  }
  return s
}

export function previousWorkingSlot(
  start: SlotInfo,
  options: ScheduleCalendarOptions,
): SlotInfo {
  let s      = start
  let safety = 0
  while (!isWorkingSlot(s, options)) {
    s = decrementOneSlot(s)
    if (++safety > 56) break
  }
  return s
}

// ── 稼働スロット計算 ─────────────────────────────────────────────

/** 2スロット間の稼働スロット数を数える（start〜end 両端含む） */
export function countWorkingSlots(
  startDate:   string,
  startPeriod: SchedulePeriod,
  endDate:     string,
  endPeriod:   SchedulePeriod,
  options:     ScheduleCalendarOptions,
): number {
  let count  = 0
  let cursor: SlotInfo = { date: startDate, period: startPeriod }
  const endAbs = datePeriodToAbsSlot(endDate, endPeriod, startDate)

  for (let safety = 0; safety < 1000; safety++) {
    const curAbs = datePeriodToAbsSlot(cursor.date, cursor.period, startDate)
    if (curAbs > endAbs) break
    if (isWorkingSlot(cursor, options)) count++
    cursor = advanceOneSlot(cursor)
  }
  return Math.max(1, count)
}

/**
 * 稼働スロットを n 個分前進する。n < 0 の場合は後退する。
 * start は稼働スロット上を前提とする。
 */
export function advanceWorkingSlots(
  start:   SlotInfo,
  n:       number,
  options: ScheduleCalendarOptions,
): SlotInfo {
  if (n === 0) return start
  let slot = start
  if (n > 0) {
    for (let i = 0; i < n; i++) {
      slot = nextWorkingSlot(advanceOneSlot(slot), options)
    }
  } else {
    for (let i = 0; i > n; i--) {
      slot = previousWorkingSlot(decrementOneSlot(slot), options)
    }
  }
  return slot
}

// ── 絶対スロットインデックス ────────────────────────────────────

export function datePeriodToAbsSlot(
  date: string,
  period: SchedulePeriod,
  viewStart: string,
): number {
  const diff = dayDiff(date, viewStart)
  return diff * 2 + (period === 'pm' ? 1 : 0)
}

export function absSlotToDatePeriod(absSlot: number, viewStart: string): SlotInfo {
  const dayOffset = Math.floor(absSlot / 2)
  const periodBit = ((absSlot % 2) + 2) % 2
  return {
    date:   addDays(viewStart, dayOffset),
    period: periodBit === 0 ? 'am' : 'pm',
  }
}

// ── 工程のシフト / リサイズ（カレンダースロットベース） ────────────

export function shiftItemBySlots(
  item: ItemDates,
  deltaSlots: number,
  viewStart: string,
): ItemDates {
  const s    = datePeriodToAbsSlot(item.start_date, item.start_period, viewStart) + deltaSlots
  const e    = datePeriodToAbsSlot(item.end_date,   item.end_period,   viewStart) + deltaSlots
  const sSl  = absSlotToDatePeriod(s, viewStart)
  const eSl  = absSlotToDatePeriod(e, viewStart)
  return {
    start_date: sSl.date, start_period: sSl.period,
    end_date:   eSl.date, end_period:   eSl.period,
  }
}

export function resizeItemStart(
  item: ItemDates,
  deltaSlots: number,
  viewStart: string,
): ItemDates {
  const origStart = datePeriodToAbsSlot(item.start_date, item.start_period, viewStart)
  const origEnd   = datePeriodToAbsSlot(item.end_date,   item.end_period,   viewStart)
  const newStart  = Math.min(origStart + deltaSlots, origEnd)
  const sl        = absSlotToDatePeriod(newStart, viewStart)
  return {
    start_date: sl.date, start_period: sl.period,
    end_date: item.end_date, end_period: item.end_period,
  }
}

export function resizeItemEnd(
  item: ItemDates,
  deltaSlots: number,
  viewStart: string,
): ItemDates {
  const origStart = datePeriodToAbsSlot(item.start_date, item.start_period, viewStart)
  const origEnd   = datePeriodToAbsSlot(item.end_date,   item.end_period,   viewStart)
  const newEnd    = Math.max(origEnd + deltaSlots, origStart)
  const sl        = absSlotToDatePeriod(newEnd, viewStart)
  return {
    start_date: item.start_date, start_period: item.start_period,
    end_date: sl.date, end_period: sl.period,
  }
}

// ── 稼働スロットへスナップ ──────────────────────────────────────

/** 移動後: 開始を稼働スロットへスナップし、元の稼働スロット数を維持 */
export function snapMoveToWorking(
  origDates: ItemDates,
  newDates:  ItemDates,
  options:   ScheduleCalendarOptions,
): ItemDates {
  const duration = countWorkingSlots(
    origDates.start_date, origDates.start_period,
    origDates.end_date,   origDates.end_period,
    options,
  )
  const newStart = nextWorkingSlot({ date: newDates.start_date, period: newDates.start_period }, options)
  const newEnd   = duration <= 1 ? newStart : advanceWorkingSlots(newStart, duration - 1, options)
  return {
    start_date: newStart.date, start_period: newStart.period,
    end_date:   newEnd.date,   end_period:   newEnd.period,
  }
}

/** リサイズ終了: 終了スロットを稼働スロットへスナップ（end >= start 保証） */
export function snapResizeEndToWorking(
  newDates: ItemDates,
  options:  ScheduleCalendarOptions,
): ItemDates {
  let newEnd = nextWorkingSlot({ date: newDates.end_date, period: newDates.end_period }, options)
  const startAbs = datePeriodToAbsSlot(newDates.start_date, newDates.start_period, newDates.start_date)
  const endAbs   = datePeriodToAbsSlot(newEnd.date, newEnd.period, newDates.start_date)
  if (endAbs < startAbs) {
    newEnd = nextWorkingSlot({ date: newDates.start_date, period: newDates.start_period }, options)
  }
  return { ...newDates, end_date: newEnd.date, end_period: newEnd.period }
}

/** リサイズ開始: 開始スロットを稼働スロットへスナップ（start <= end 保証） */
export function snapResizeStartToWorking(
  newDates: ItemDates,
  options:  ScheduleCalendarOptions,
): ItemDates {
  let newStart = nextWorkingSlot({ date: newDates.start_date, period: newDates.start_period }, options)
  const startAbs = datePeriodToAbsSlot(newStart.date, newStart.period, newDates.start_date)
  const endAbs   = datePeriodToAbsSlot(newDates.end_date, newDates.end_period, newDates.start_date)
  if (startAbs > endAbs) {
    newStart = previousWorkingSlot({ date: newDates.end_date, period: newDates.end_period }, options)
  }
  return { ...newDates, start_date: newStart.date, start_period: newStart.period }
}

// ── buildScheduleDates ──────────────────────────────────────────

export function buildScheduleDates<T extends { duration_slots: number }>(
  items: T[],
  startDate: string,
  options: ScheduleCalendarOptions = DEFAULT_CALENDAR,
  bufferSlotsBetweenItems = 0,
): (T & ItemDates)[] {
  let cursor = nextWorkingSlot({ date: startDate, period: 'am' }, options)

  return items.map(item => {
    const startSlot = cursor
    let endSlot     = cursor
    let remaining   = Math.max(1, item.duration_slots) - 1

    while (remaining > 0) {
      const next = advanceOneSlot(endSlot)
      endSlot = nextWorkingSlot(next, options)
      remaining--
    }

    let afterEnd = advanceOneSlot(endSlot)
    for (let b = 0; b < bufferSlotsBetweenItems; b++) {
      afterEnd = advanceOneSlot(afterEnd)
    }
    cursor = nextWorkingSlot(afterEnd, options)

    return {
      ...item,
      start_date:   startSlot.date,
      start_period: startSlot.period,
      end_date:     endSlot.date,
      end_period:   endSlot.period,
    }
  })
}

// ── タイムライン列型 ─────────────────────────────────────────────

export type TimelineColumn =
  | { type: 'slot';        date: string; period: 'am' | 'pm' }
  | { type: 'non-working'; date: string }

export const SLOT_WIDTH        = 30   // px: 稼働スロット（AM or PM）
export const NON_WORKING_WIDTH = 12   // px: 休業日カラム

/** viewStart から numDays 日分のタイムライン列を生成する */
export function getTimelineColumns(
  startDate: string,
  numDays:   number,
  options:   ScheduleCalendarOptions,
): TimelineColumn[] {
  const cols: TimelineColumn[] = []
  for (let i = 0; i < numDays; i++) {
    const date = addDays(startDate, i)
    if (isWorkingDay(date, options)) {
      cols.push({ type: 'slot', date, period: 'am' })
      cols.push({ type: 'slot', date, period: 'pm' })
    } else {
      cols.push({ type: 'non-working', date })
    }
  }
  return cols
}

/** 列配列の総幅（px） */
export function getTimelineTotalWidth(columns: TimelineColumn[]): number {
  return columns.reduce(
    (sum, c) => sum + (c.type === 'slot' ? SLOT_WIDTH : NON_WORKING_WIDTH),
    0,
  )
}

// ── ピクセル ↔ スロット座標変換 ──────────────────────────────────

/**
 * タイムライン列ごとの画面内ピクセル位置と稼働スロット順序を付加した型。
 * xStart = 左端(px), xEnd = 右端(px, exclusive)
 * workingSlotIndex = 稼働スロット列の通し番号（0,1,2,...）。休業日列は null。
 *
 * drag / resize の delta は必ずこの workingSlotIndex の差分で計算する。
 * カレンダー絶対スロット（datePeriodToAbsSlot）を使うと非稼働日分の余分な
 * delta が混入するため、drag 計算には使用しない。
 */
export type ColumnLayout = TimelineColumn & {
  xStart:           number
  xEnd:             number
  workingSlotIndex: number | null  // 稼働列のみ。休業日列は null
}

/**
 * TimelineColumn[] に累積ピクセル位置と workingSlotIndex を付加して返す。
 * 純粋関数・テスト可能。
 */
export function buildColumnLayout(columns: TimelineColumn[]): ColumnLayout[] {
  const result: ColumnLayout[] = []
  let x   = 0
  let wsi = 0
  for (const col of columns) {
    const w = col.type === 'slot' ? SLOT_WIDTH : NON_WORKING_WIDTH
    result.push({
      ...col,
      xStart:           x,
      xEnd:             x + w,
      workingSlotIndex: col.type === 'slot' ? wsi++ : null,
    })
    x += w
  }
  return result
}

/**
 * タイムライン内絶対X座標（列グリッド左端=0）から対応する稼働スロットを返す。
 * 休業日列上のポインターは最近傍の稼働スロットにスナップする。
 * 稼働列が存在しない場合は null。
 *
 * 戻り値の workingSlotIndex を drag / resize の delta 計算に使用することで、
 * 非稼働日（12px 列）を跨いでも座標ズレが発生しない single source of truth になる。
 *
 * delta = pointerXToSlot(curX).workingSlotIndex
 *       - pointerXToSlot(startX).workingSlotIndex
 *
 * - scrollLeft や LEFT_WIDTH の減算はこの関数の外（呼び出し側）で行う。
 * - drag・resize・auto-pan すべてで同じ関数を使うことで座標ズレを防ぐ。
 */
export function pointerXToSlot(
  timelineX: number,
  layout: ColumnLayout[],
): { date: string; period: 'am' | 'pm'; workingSlotIndex: number } | null {
  if (layout.length === 0) return null

  // グリッド範囲にクランプ
  const x = Math.max(
    layout[0].xStart,
    Math.min(timelineX, layout[layout.length - 1].xEnd - 0.001),
  )

  // 二分探索: layout[lo].xStart <= x < layout[lo].xEnd を満たす lo を求める
  let lo = 0, hi = layout.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (layout[mid].xStart <= x) lo = mid
    else hi = mid - 1
  }
  const col = layout[lo]

  if (col.type === 'slot' && col.workingSlotIndex !== null) {
    return { date: col.date, period: col.period, workingSlotIndex: col.workingSlotIndex }
  }

  // 休業日列 → 最近傍の稼働スロットにスナップ
  let leftCol:  (typeof layout[0] & { type: 'slot'; workingSlotIndex: number }) | null = null
  let rightCol: (typeof layout[0] & { type: 'slot'; workingSlotIndex: number }) | null = null
  for (let i = lo - 1; i >= 0; i--) {
    const c = layout[i]
    if (c.type === 'slot' && c.workingSlotIndex !== null) {
      leftCol = c as typeof layout[0] & { type: 'slot'; workingSlotIndex: number }
      break
    }
  }
  for (let i = lo + 1; i < layout.length; i++) {
    const c = layout[i]
    if (c.type === 'slot' && c.workingSlotIndex !== null) {
      rightCol = c as typeof layout[0] & { type: 'slot'; workingSlotIndex: number }
      break
    }
  }

  const midX    = (col.xStart + col.xEnd) / 2
  const picked  = x <= midX ? (leftCol ?? rightCol) : (rightCol ?? leftCol)
  if (!picked) return null
  return { date: picked.date, period: picked.period, workingSlotIndex: picked.workingSlotIndex }
}

// ── working slot ベースのシフト / リサイズ ───────────────────────
//
// カレンダー絶対スロット（shiftItemBySlots 等）ではなく稼働スロット単位で操作する。
// drag delta = curWorkingSlotIndex - startWorkingSlotIndex を渡す。
// 非稼働日を跨いでも "1 working slot 列 = 1 delta" が保証される。

/**
 * 工程を workingDelta 稼働スロット分だけシフトする。
 * 開始・終了の両方を同数だけ前進/後退し、工程長（稼働スロット数）を保つ。
 */
export function shiftItemByWorkingSlots(
  item:         ItemDates,
  workingDelta: number,
  options:      ScheduleCalendarOptions,
): ItemDates {
  if (workingDelta === 0) return item
  const newStart = advanceWorkingSlots({ date: item.start_date, period: item.start_period }, workingDelta, options)
  const newEnd   = advanceWorkingSlots({ date: item.end_date,   period: item.end_period   }, workingDelta, options)
  return {
    start_date:   newStart.date,
    start_period: newStart.period,
    end_date:     newEnd.date,
    end_period:   newEnd.period,
  }
}

/**
 * 開始スロットを workingDelta 稼働スロット分だけ変更する（左端リサイズ）。
 * 最低1スロット長を保証する（start > end になる場合は start = end に固定）。
 */
export function resizeItemStartByWorking(
  item:         ItemDates,
  workingDelta: number,
  options:      ScheduleCalendarOptions,
): ItemDates {
  const newStart = advanceWorkingSlots({ date: item.start_date, period: item.start_period }, workingDelta, options)
  // start が end を超えた場合は end に固定
  const clampedStart = (
    newStart.date > item.end_date ||
    (newStart.date === item.end_date && newStart.period > item.end_period)
  ) ? { date: item.end_date, period: item.end_period } : newStart
  return {
    start_date:   clampedStart.date,
    start_period: clampedStart.period,
    end_date:     item.end_date,
    end_period:   item.end_period,
  }
}

/**
 * 終了スロットを workingDelta 稼働スロット分だけ変更する（右端リサイズ）。
 * 最低1スロット長を保証する（end < start になる場合は end = start に固定）。
 */
export function resizeItemEndByWorking(
  item:         ItemDates,
  workingDelta: number,
  options:      ScheduleCalendarOptions,
): ItemDates {
  const newEnd = advanceWorkingSlots({ date: item.end_date, period: item.end_period }, workingDelta, options)
  // end が start より前になった場合は start に固定
  const clampedEnd = (
    newEnd.date < item.start_date ||
    (newEnd.date === item.start_date && newEnd.period < item.start_period)
  ) ? { date: item.start_date, period: item.start_period } : newEnd
  return {
    start_date:   item.start_date,
    start_period: item.start_period,
    end_date:     clampedEnd.date,
    end_period:   clampedEnd.period,
  }
}

// ── ビュー内スロット範囲（後方互換 & テスト用）──────────────────

export type SlotRange = {
  clippedStart:  number
  clippedEnd:    number
  hasLeftClip:   boolean
  hasRightClip:  boolean
}

export function getViewSlotRange(
  dates: ItemDates,
  viewStart: string,
  totalSlots: number,
): SlotRange | null {
  if (!dates.start_date || !dates.end_date) return null
  if (dates.start_date > dates.end_date) return null

  const absStart = datePeriodToAbsSlot(dates.start_date, dates.start_period, viewStart)
  const absEnd   = datePeriodToAbsSlot(dates.end_date,   dates.end_period,   viewStart)

  if (absStart >= totalSlots || absEnd < 0) return null

  const clippedStart = Math.max(0, absStart)
  const clippedEnd   = Math.min(totalSlots - 1, absEnd)
  if (clippedStart > clippedEnd) return null

  return {
    clippedStart,
    clippedEnd,
    hasLeftClip:  absStart < 0,
    hasRightClip: absEnd >= totalSlots,
  }
}

// ── 重複検出 ──────────────────────────────────────────────────

export type ConflictableItem = {
  id:          string
  vendor_name: string | null
  start_date:  string | null
  end_date:    string | null
}

export function detectConflictIds(items: ConflictableItem[]): Set<string> {
  const conflictedIds = new Set<string>()
  const byVendor      = new Map<string, ConflictableItem[]>()

  for (const item of items) {
    if (!item.vendor_name || !item.start_date || !item.end_date) continue
    const group = byVendor.get(item.vendor_name) ?? []
    group.push(item)
    byVendor.set(item.vendor_name, group)
  }

  for (const group of byVendor.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i], b = group[j]
        if (a.start_date! <= b.end_date! && a.end_date! >= b.start_date!) {
          conflictedIds.add(a.id)
          conflictedIds.add(b.id)
        }
      }
    }
  }
  return conflictedIds
}

// ── 休業日にかかる工程（開始・終了が休業日／休業日だけにある工程） ────────
//
// 工程編集フォームでは休業日にも登録でき、休業日設定の変更で既存の工程が休業日に重なることもある。
// 既存の working slot 計算は「開始・終了が稼働スロット上」を前提にしているため、そのまま使うと
//   - 休業日だけの工程は稼働スロット数 0 → countWorkingSlots() が 1 として扱い、1 日工程が半日になる
//   - 開始が休業日の工程は、移動すると休業日の分だけずれる
// ここではそれらの工程だけを扱う。開始・終了とも稼働スロット上の工程は既存の関数をそのまま使う（仕様を変えない）。
// どの関数も、利用者のドラッグ操作の結果を計算するだけで、既存の工程を自動で書き換えない。

export type NonWorkingInfo = {
  /** 工程が覆う稼働スロット数（0 もありうる。countWorkingSlots と違い 1 に切り上げない） */
  workingSlots:  number
  /** 工程が覆うカレンダー上のスロット数（休業日も数える） */
  calendarSlots: number
  /** 開始スロットが休業日 */
  startOff:      boolean
  /** 終了スロットが休業日 */
  endOff:        boolean
  /** すべて休業日（稼働スロットが 0） */
  allOff:        boolean
  /** 工程が長すぎて数えていない（MAX_NONWORKING_SPAN_SLOTS 超）。workingSlots は信用できない */
  exceeded:      boolean
}

/** 休業日にかかる工程の計算で数えるスロット数の上限（1000 日分）。超える工程は移動・リサイズの結果を保証しない */
export const MAX_NONWORKING_SPAN_SLOTS = 2000

/** 工程が休業日にどうかかっているか。日付が無い・開始 > 終了なら null */
export function getNonWorkingInfo(dates: ItemDates, options: ScheduleCalendarOptions): NonWorkingInfo | null {
  if (!dates.start_date || !dates.end_date) return null
  const startAbs = datePeriodToAbsSlot(dates.start_date, dates.start_period, dates.start_date)
  const endAbs   = datePeriodToAbsSlot(dates.end_date,   dates.end_period,   dates.start_date)
  if (endAbs < startAbs) return null
  const calendarSlots = endAbs - startAbs + 1
  const startOff = !isWorkingDay(dates.start_date, options)
  const endOff   = !isWorkingDay(dates.end_date, options)
  // 上限を超える工程は途中までしか数えられないので、数えずに「保証できない」とする（途中までの数で工期を決めない）
  if (calendarSlots > MAX_NONWORKING_SPAN_SLOTS) {
    return { workingSlots: 0, calendarSlots, startOff, endOff, allOff: false, exceeded: true }
  }
  let working = 0
  let cursor: SlotInfo = { date: dates.start_date, period: dates.start_period }
  for (let i = 0; i < calendarSlots; i++) {
    if (isWorkingSlot(cursor, options)) working++
    cursor = advanceOneSlot(cursor)
  }
  return { workingSlots: working, calendarSlots, startOff, endOff, allOff: working === 0, exceeded: false }
}

/** 開始または終了が休業日にある工程か（ドラッグで専用の計算を使う工程） */
export function touchesNonWorking(info: NonWorkingInfo | null): boolean {
  return info !== null && (info.startOff || info.endOff)
}

// ── 探索の成功を確かめながら進む（休業日にかかる工程の計算専用） ──────────────
// nextWorkingSlot / previousWorkingSlot は 56 スロットで探索を打ち切り、そのとき休業日のスロットを返す。
// advanceWorkingSlots はそれを繰り返すため、途中で打ち切られても次の反復で偶然稼働日に着くと、
// 正しくない位置（例: PM のはずが AM）を稼働日として返してしまう。
// 以下の関数は 1 回ごとに稼働スロットに着いたかを確かめ、着かなければ null（計算を中止）を返す。
// 通常の工程（開始・終了とも稼働スロット上）は従来の関数をそのまま使う。

/** 次の稼働スロット（start が稼働なら start）。探索の上限で見つからなければ null */
export function nextWorkingSlotStrict(start: SlotInfo, options: ScheduleCalendarOptions): SlotInfo | null {
  const s = nextWorkingSlot(start, options)
  return isWorkingSlot(s, options) ? s : null
}

/** 前の稼働スロット（start が稼働なら start）。探索の上限で見つからなければ null */
export function previousWorkingSlotStrict(start: SlotInfo, options: ScheduleCalendarOptions): SlotInfo | null {
  const s = previousWorkingSlot(start, options)
  return isWorkingSlot(s, options) ? s : null
}

/**
 * 稼働スロットを n 個分前進（n < 0 は後退）。advanceWorkingSlots と同じ進み方だが、
 * 1 スロットごとの探索がすべて成功したときだけ結果を返す（途中で上限に達したら null）。
 * start は稼働スロットであること（休業日なら null）
 */
export function advanceWorkingSlotsStrict(start: SlotInfo, n: number, options: ScheduleCalendarOptions): SlotInfo | null {
  if (!isWorkingSlot(start, options)) return null
  let slot: SlotInfo | null = start
  for (let i = 0; i < Math.abs(n); i++) {
    slot = n > 0
      ? nextWorkingSlotStrict(advanceOneSlot(slot), options)
      : previousWorkingSlotStrict(decrementOneSlot(slot), options)
    if (!slot) return null
  }
  return slot
}

/** a が b より後か（スロット単位） */
function slotAfter(a: SlotInfo, b: SlotInfo): boolean {
  return a.date > b.date || (a.date === b.date && a.period === 'pm' && b.period === 'am')
}

/**
 * 開始・終了の一方が休業日で、稼働スロットを 1 つ以上含む工程の移動。
 * 最初の稼働スロットを基準に workingDelta だけ動かし、稼働スロット数（工期）を保つ。
 * 例: 日曜 AM〜月曜 PM（稼働 2 スロット）を +1 → 月曜 PM〜火曜 AM
 * 移動量 0 なら item をそのまま返す。計算できない（長すぎる工程・途中の探索が上限に達した）ときは null
 */
export function moveItemTouchingNonWorking(
  item:         ItemDates,
  workingDelta: number,
  options:      ScheduleCalendarOptions,
): ItemDates | null {
  if (workingDelta === 0) return item
  const info = getNonWorkingInfo(item, options)
  if (!info || info.exceeded || info.workingSlots === 0) return null
  const anchor = nextWorkingSlotStrict({ date: item.start_date, period: item.start_period }, options)
  if (!anchor) return null
  const newStart = advanceWorkingSlotsStrict(anchor, workingDelta, options)
  if (!newStart) return null
  const newEnd = advanceWorkingSlotsStrict(newStart, info.workingSlots - 1, options)
  if (!newEnd) return null
  return {
    start_date: newStart.date, start_period: newStart.period,
    end_date:   newEnd.date,   end_period:   newEnd.period,
  }
}

/**
 * 休業日だけにある工程（稼働スロット 0）を、指定した稼働日へ置く。
 * - 開始の AM/PM は元のまま（AM 開始の 1 日工程は AM〜PM の 1 日のまま。PM 開始の半日工程は PM の半日）
 * - 工期はカレンダー上のスロット数を稼働スロット数として保つ（日曜の 1 日工程 → 稼働日の 1 日。半日 → 半日）
 * targetDate が休業日なら、その後の最初の稼働日に置く。計算できないときは null
 */
export function placeNonWorkingItemOn(
  item:       ItemDates,
  targetDate: string,
  options:    ScheduleCalendarOptions,
): ItemDates | null {
  const info = getNonWorkingInfo(item, options)
  if (!info || info.exceeded) return null
  const newStart = nextWorkingSlotStrict({ date: targetDate, period: item.start_period }, options)
  if (!newStart) return null
  const newEnd = advanceWorkingSlotsStrict(newStart, info.calendarSlots - 1, options)
  if (!newEnd) return null
  return {
    start_date: newStart.date, start_period: newStart.period,
    end_date:   newEnd.date,   end_period:   newEnd.period,
  }
}

/**
 * 開始・終了が休業日の工程のリサイズ。休業日にある端は最初（最後）の稼働スロットから数える。
 * resizeItemStartByWorking / resizeItemEndByWorking → snapResize*ToWorking と同じ規則
 * （反対側の端を越えたら反対側に止め、稼働スロットへ寄せる）で、途中の探索がすべて成功したときだけ結果を返す。
 * 反対側の端は変えない。移動量 0 なら item、計算できないときは null
 */
export function resizeItemTouchingNonWorking(
  item:         ItemDates,
  side:         'start' | 'end',
  workingDelta: number,
  options:      ScheduleCalendarOptions,
): ItemDates | null {
  if (workingDelta === 0) return item
  const info = getNonWorkingInfo(item, options)
  if (!info || info.exceeded) return null
  const start: SlotInfo = { date: item.start_date, period: item.start_period }
  const end:   SlotInfo = { date: item.end_date,   period: item.end_period }
  if (side === 'start') {
    const anchor = nextWorkingSlotStrict(start, options)
    if (!anchor) return null
    let s = advanceWorkingSlotsStrict(anchor, workingDelta, options)
    if (!s) return null
    if (slotAfter(s, end)) s = end
    let snapped = nextWorkingSlotStrict(s, options)
    if (!snapped) return null
    if (slotAfter(snapped, end)) snapped = previousWorkingSlotStrict(end, options)
    if (!snapped) return null
    return { ...item, start_date: snapped.date, start_period: snapped.period }
  }
  const anchor = previousWorkingSlotStrict(end, options)
  if (!anchor) return null
  let e = advanceWorkingSlotsStrict(anchor, workingDelta, options)
  if (!e) return null
  if (slotAfter(start, e)) e = start
  let snapped = nextWorkingSlotStrict(e, options)
  if (snapped && slotAfter(start, snapped)) snapped = nextWorkingSlotStrict(start, options)
  if (!snapped) return null
  return { ...item, end_date: snapped.date, end_period: snapped.period }
}

/**
 * リサイズの基準をそろえる。休業日にある開始（終了）は、最初（最後）の稼働スロットから数える。
 * 反対側の端は変えない（終了が休業日の工程の開始をリサイズしても、終了は休業日のまま）。
 * 開始・終了とも稼働スロット上の工程はそのまま返す。
 */
export function anchorForResize(
  item:    ItemDates,
  side:    'start' | 'end',
  options: ScheduleCalendarOptions,
): ItemDates {
  if (side === 'start') {
    const s = nextWorkingSlot({ date: item.start_date, period: item.start_period }, options)
    return { ...item, start_date: s.date, start_period: s.period }
  }
  const e = previousWorkingSlot({ date: item.end_date, period: item.end_period }, options)
  return { ...item, end_date: e.date, end_period: e.period }
}

/** 休業日にかかる工程のドラッグの種類 */
export type NonWorkingDragKind = 'place' | 'move' | 'resize-start' | 'resize-end'

/**
 * 休業日にかかる工程のドラッグ結果が、保存してよい日程かを確かめる。
 * nextWorkingSlot / previousWorkingSlot には探索の上限（56 スロット）があり、長い休業が続くと休業日のスロットを返す。
 * 上限で止まった結果や数えきれない長期工程の結果は保存しない（false）。
 * - 開始 ≤ 終了、数えられる長さであること
 * - place（休業日だけの工程を置く）: 開始・終了が稼働日、開始の AM/PM が元のまま、稼働スロット数 = 元のカレンダー上のスロット数
 * - move（開始・終了が休業日の工程を動かす）: 開始・終了が稼働日、稼働スロット数が元と同じ
 * - resize-start / resize-end: 動かした端が稼働日、動かしていない端が元のまま、稼働スロットが 1 以上
 */
export function isValidNonWorkingDragResult(
  orig:    ItemDates,
  result:  ItemDates,
  kind:    NonWorkingDragKind,
  options: ScheduleCalendarOptions,
): boolean {
  const before = getNonWorkingInfo(orig, options)
  const after  = getNonWorkingInfo(result, options)
  if (!before || !after || before.exceeded || after.exceeded) return false
  switch (kind) {
    case 'place':
      return !after.startOff && !after.endOff
        && result.start_period === orig.start_period
        && after.workingSlots === before.calendarSlots
    case 'move':
      return before.workingSlots > 0 && !after.startOff && !after.endOff
        && after.workingSlots === before.workingSlots
    case 'resize-start':
      return !after.startOff && after.workingSlots >= 1
        && result.end_date === orig.end_date && result.end_period === orig.end_period
    case 'resize-end':
      return !after.endOff && after.workingSlots >= 1
        && result.start_date === orig.start_date && result.start_period === orig.start_period
  }
}

// ── 工程表の表示期間 ─────────────────────────────────────────────

/** 最後の工程の終了日の後に表示する予備の日数 */
export const TIMELINE_TAIL_DAYS = 14
/**
 * 1 画面で表示する日数の上限（約 6 か月）。列は 1 日 2 列（休業日は 1 列）で、行 × 列のセルを描くため、
 * 長い工期やスクロールの繰り返しで DOM が際限なく増えないようにする（30 工程 × 1 年分では約 2 万セルになり、
 * ドラッグ中の描画が 1 回 100ms を超えた）。続きは「次週 →」で表示期間を送って見る
 */
export const TIMELINE_MAX_DAYS = 180

/**
 * 表示開始日から、登録済みの工程・AI 工程案の最後の日（終了日、無ければ開始日）＋予備日数までを表示するのに必要な日数。
 * 日付のある工程が無い・最後の日が表示開始日より前なら 0
 */
export function getRequiredTimelineDays(
  viewStart: string,
  items:     Array<{ start_date?: string | null; end_date?: string | null }>,
  tailDays:  number = TIMELINE_TAIL_DAYS,
): number {
  let last: string | null = null
  for (const i of items) {
    const d = i.end_date || i.start_date
    if (d && (!last || d > last)) last = d
  }
  if (!last) return 0
  const days = dayDiff(last, viewStart) + 1
  return days > 0 ? days + tailDays : 0
}

/** 表示日数：現在の日数と必要な日数の大きい方（上限 TIMELINE_MAX_DAYS） */
export function getTimelineDays(currentDays: number, requiredDays: number): number {
  return Math.min(TIMELINE_MAX_DAYS, Math.max(currentDays, requiredDays))
}
