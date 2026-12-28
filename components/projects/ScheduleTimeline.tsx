'use client'

import { useState, useEffect, useCallback, useRef, useMemo, memo } from 'react'
import type { ScheduleItem } from '@/lib/services/schedule'
import type { AIScheduleDraftItem } from '@/lib/ai/schedule/generate-schedule'
import {
  addDays, todayJST,
  shiftItemByWorkingSlots, resizeItemStartByWorking, resizeItemEndByWorking,
  snapMoveToWorking, snapResizeEndToWorking, snapResizeStartToWorking,
  detectConflictIds,
  getTimelineColumns, getTimelineTotalWidth,
  buildColumnLayout, pointerXToSlot,
  DEFAULT_CALENDAR,
  getNonWorkingInfo, touchesNonWorking, moveItemTouchingNonWorking, placeNonWorkingItemOn, resizeItemTouchingNonWorking,
  isValidNonWorkingDragResult,
  getRequiredTimelineDays, getTimelineDays, TIMELINE_MAX_DAYS,
  type NonWorkingInfo, type NonWorkingDragKind,
  type ItemDates, type TimelineColumn, type ScheduleCalendarOptions,
  type ColumnLayout,
  SLOT_WIDTH, NON_WORKING_WIDTH,
} from '@/lib/services/schedule-slots'
import {
  getCategoryPalette, getBarPalette, isValidBarColor, normalizeCategory, withAlpha, planBarLabel, buildBarTooltip,
  DEFAULT_PALETTE, DELAYED_COLOR, BAR_LABEL_PADDING_LEFT,
  type BarPalette,
} from '@/lib/services/schedule-timeline-style'

// ── 定数 ─────────────────────────────────────────────────────

const LEFT_WIDTH    = 188
const INIT_NUM_DAYS = 60   // 初期表示日数（工程の最後の日＋予備日数がこれより先なら、そこまで表示する）
const EXTEND_DAYS   = 30   // 右端に近づいたときに増やす日数
const EXTEND_ZONE   = 300  // 右端からこの距離(px)以内にスクロールしたら日数を増やす
const AUTO_PAN_ZONE = 80   // エッジゾーン(px)
const AUTO_PAN_SPEE = 7    // スクロール速度(px/frame)

// ── 型 ──────────────────────────────────────────────────────

type DragType = 'move' | 'resize-start' | 'resize-end'

type DragState = {
  itemId:            string
  isDraft:           boolean
  type:              DragType
  // clientX at drag start — used only for the didMove pixel threshold
  startPointerX:          number
  currentPointerX:        number
  currentPointerY:        number
  originalDates:          ItemDates
  viewStart:              string
  // Working slot ORDINAL under the pointer at drag start.
  // Delta = curWorkingSlotIndex - startWorkingSlotIndex (excludes non-working days).
  // This is the single source of truth for drag/resize distance.
  startWorkingSlotIndex:  number | null
  currentDeltaSlots:      number
  didMove:                boolean
  // 休業日にかかる工程（開始・終了が休業日、または休業日だけ）。null なら通常の工程
  nonWorking:             NonWorkingInfo | null
  // 休業日だけの工程の移動先：ポインターの下にある稼働日（休業日の列の上なら null）
  targetDate:             string | null
}

type Props = {
  items:                 ScheduleItem[]
  conflictedIds:         Set<string>
  calendarOptions?:      ScheduleCalendarOptions
  onItemClick:           (item: ScheduleItem) => void
  draftItems?:           AIScheduleDraftItem[]
  onDraftClick?:         (item: AIScheduleDraftItem) => void
  onItemDragComplete?:   (itemId: string, dates: ItemDates) => Promise<void>
  onDraftDragComplete?:  (draftId: string, dates: ItemDates) => void
}

// ── 状態ラベル・行の高さ ────────────────────────────────────
// バーの色は工種（category）で決める（schedule-timeline-style.ts）。状態は左列のラベルで示し、遅延はバーにも赤枠で出す。

const STATUS_CHIP: Record<string, { bg: string; text: string }> = {
  planned:     { bg: '#EFF6FF', text: '#1D4ED8' },
  confirmed:   { bg: '#D1FAE5', text: '#065F46' },
  in_progress: { bg: '#DBEAFE', text: '#1D4ED8' },
  done:        { bg: '#DCFCE7', text: '#166534' },
  delayed:     { bg: '#FEE2E2', text: '#991B1B' },
}
const STATUS_LABELS: Record<string, string> = {
  planned: '予定', confirmed: '確定', in_progress: '施工中', done: '完了', delayed: '遅延',
}
const DRAFT_CHIP = { bg: '#E0F2FE', text: '#0369A1' }

/** 休業日にかかる工程の強調色（橙。遅延の赤・重複の ⚠ と区別する） */
const OFF_DAY_COLOR = '#D97706'

const ROW_HEIGHT = 56   // 工程 1 行の高さ（左列 3 行・バー内 2 行が収まる）
const BAR_INSET  = 6    // セル上下からバーまでの余白

const DOW_JA = ['日', '月', '火', '水', '木', '金', '土']

// ── 純粋ヘルパー ─────────────────────────────────────────────

function makeDates(item: ScheduleItem): ItemDates {
  return {
    start_date:   item.start_date   ?? '',
    start_period: item.start_period ?? 'am',
    end_date:     item.end_date     ?? '',
    end_period:   item.end_period   ?? 'pm',
  }
}
function makeDraftDates(d: AIScheduleDraftItem): ItemDates {
  return {
    start_date:   d.start_date   ?? '',
    start_period: d.start_period ?? 'am',
    end_date:     d.end_date     ?? '',
    end_period:   d.end_period   ?? 'pm',
  }
}

function formatDates(d: ItemDates, which: 'start' | 'end'): string | null {
  const date = which === 'start' ? d.start_date : d.end_date
  if (!date) return null
  const period = which === 'start' ? d.start_period : d.end_period
  return `${date.slice(5).replace('-', '/')} ${period.toUpperCase()}`
}

// delta = working slot ordinal difference (non-working days excluded).
// Uses advanceWorkingSlots internally, so crossing weekends/holidays is correct.
/**
 * 休業日にかかる工程（ds.nonWorking あり）のドラッグ結果。
 * 結果が保存してよい日程か（isValidNonWorkingDragResult）も返す。ok: false の結果は表示にも保存にも使わない
 */
function computeNonWorkingDrag(orig: ItemDates, ds: DragState, options: ScheduleCalendarOptions): { dates: ItemDates; ok: boolean } | null {
  const nw = ds.nonWorking
  if (!nw) return null
  // 長すぎて数えられない工程は、どの操作も結果を保証できない
  if (nw.exceeded) return ds.didMove ? { dates: orig, ok: false } : { dates: orig, ok: true }
  // 休業日だけの工程：ポインターの下の稼働日へ置く（AM/PM と工期を保つ）。リサイズはできない
  if (nw.allOff) {
    if (ds.type !== 'move' || !ds.targetDate) return { dates: orig, ok: true }
    return checked(orig, placeNonWorkingItemOn(orig, ds.targetDate, options), 'place', options)
  }
  if (ds.currentDeltaSlots === 0) return { dates: orig, ok: true }
  // 開始・終了が休業日の工程：最初（最後）の稼働スロットを基準にする。途中の探索が上限に達したら null（保存しない）
  switch (ds.type) {
    case 'move':
      return checked(orig, moveItemTouchingNonWorking(orig, ds.currentDeltaSlots, options), 'move', options)
    case 'resize-start':
      return checked(orig, resizeItemTouchingNonWorking(orig, 'start', ds.currentDeltaSlots, options), 'resize-start', options)
    case 'resize-end':
      return checked(orig, resizeItemTouchingNonWorking(orig, 'end', ds.currentDeltaSlots, options), 'resize-end', options)
  }
}

/** 計算結果（null は計算中止）を、保存してよい日程か確かめた形にする */
function checked(orig: ItemDates, dates: ItemDates | null, kind: NonWorkingDragKind, options: ScheduleCalendarOptions): { dates: ItemDates; ok: boolean } {
  if (!dates) return { dates: orig, ok: false }
  return { dates, ok: isValidNonWorkingDragResult(orig, dates, kind, options) }
}

function applyDrag(orig: ItemDates, ds: DragState, options: ScheduleCalendarOptions): ItemDates {
  // 休業日にかかる工程：保証できない結果は表示しない（元の位置のまま）
  const nw = computeNonWorkingDrag(orig, ds, options)
  if (nw) return nw.ok ? nw.dates : orig
  if (ds.currentDeltaSlots === 0) return orig
  switch (ds.type) {
    case 'move':         return shiftItemByWorkingSlots(orig, ds.currentDeltaSlots, options)
    case 'resize-start': return resizeItemStartByWorking(orig, ds.currentDeltaSlots, options)
    case 'resize-end':   return resizeItemEndByWorking(orig, ds.currentDeltaSlots, options)
  }
}

function snapDates(
  newDates:  ItemDates,
  ds:        DragState,
  origDates: ItemDates,
  options:   ScheduleCalendarOptions,
): ItemDates {
  const type = ds.type
  // 休業日にかかる工程は、applyDrag（computeNonWorkingDrag）の結果がすでに確定値。
  // snapMoveToWorking は稼働スロット 0 の工程を 1 スロットとして扱うため使わない
  if (ds.nonWorking) return newDates
  switch (type) {
    case 'move':         return snapMoveToWorking(origDates, newDates, options)
    case 'resize-end':   return snapResizeEndToWorking(newDates, options)
    case 'resize-start': return snapResizeStartToWorking(newDates, options)
  }
}

function getEffectiveDates(orig: ItemDates, itemId: string, ds: DragState | null, options: ScheduleCalendarOptions): ItemDates {
  if (!ds || ds.itemId !== itemId || !ds.didMove) return orig
  return applyDrag(orig, ds, options)
}

/** 休業日にかかる工程の短い説明（左列・ツールチップ用）。かかっていなければ null */
function nonWorkingNote(info: NonWorkingInfo | null): string | null {
  if (!info) return null
  if (info.allOff) return '休業日のみ'
  if (info.startOff && info.endOff) return '開始・終了が休業日'
  if (info.startOff) return '開始が休業日'
  if (info.endOff) return '終了が休業日'
  return null
}

/** 表示期間の見出し。年をまたぐときは年も出す（長い表示期間で「12/14 〜 12/14」のように紛らわしくならないように） */
function formatRangeLabel(start: string, end: string): string {
  if (start.slice(0, 4) === end.slice(0, 4)) return `${start.slice(5).replace('-', '/')} 〜 ${end.slice(5).replace('-', '/')}`
  return `${start.replaceAll('-', '/')} 〜 ${end.replaceAll('-', '/')}`
}

function sameDates(a: ItemDates, b: ItemDates): boolean {
  return a.start_date === b.start_date && a.start_period === b.start_period
    && a.end_date === b.end_date && a.end_period === b.end_period
}

/**
 * いまのポインター位置・スクロール位置から、移動量（稼働スロット数）と休業日だけの工程の移動先を求める。
 * pointermove・自動スクロールの各フレーム・pointerup のすべてでこれを使い、表示と保存する移動先をそろえる。
 * 休業日だけの工程の移動先は、ポインターがタイムラインの見えている範囲（固定の左列より右・コンテナの内側）の
 * 稼働日の列の上にあるときだけ。それ以外（休業日の列・左列・範囲外）は null（保存しない）
 */
function readPointer(ds: DragState, clientX: number, el: HTMLElement, layout: ColumnLayout[]): { delta: number; targetDate: string | null } {
  const rect      = el.getBoundingClientRect()
  const relX      = clientX - rect.left
  const timelineX = (relX - LEFT_WIDTH) + el.scrollLeft
  let delta = 0
  const cur = pointerXToSlot(timelineX, layout)
  if (cur && ds.startWorkingSlotIndex !== null) delta = cur.workingSlotIndex - ds.startWorkingSlotIndex
  let targetDate: string | null = null
  if (ds.nonWorking?.allOff) {
    const inView = relX >= LEFT_WIDTH && relX < el.clientLeft + el.clientWidth
    targetDate = inView ? workingDateAt(timelineX, layout) : null
  }
  return { delta, targetDate }
}

/** タイムライン座標の下にある稼働日（休業日の列・範囲外なら null） */
function workingDateAt(timelineX: number, layout: ColumnLayout[]): string | null {
  const col = layout.find(c => timelineX >= c.xStart && timelineX < c.xEnd)
  return col && col.type === 'slot' ? col.date : null
}

// カラムがバーのアクティブ範囲内か
function isColActive(col: TimelineColumn, d: ItemDates): boolean {
  if (!d.start_date || !d.end_date || d.start_date > d.end_date) return false
  if (col.date < d.start_date || col.date > d.end_date) return false
  if (col.type === 'non-working') return true
  if (col.date === d.start_date && col.period === 'am' && d.start_period === 'pm') return false
  if (col.date === d.end_date   && col.period === 'pm' && d.end_period   === 'am') return false
  return true
}

type BarInfo = {
  firstSlotIdx:   number   // ビュー内最初の稼働列（無ければ -1）
  lastSlotIdx:    number   // ビュー内最後の稼働列（無ければ -1）
  firstActiveIdx: number   // ビュー内最初のアクティブ列
  lastActiveIdx:  number   // ビュー内最後のアクティブ列
  hasLeftClip:    boolean
  hasRightClip:   boolean
  totalWidthPx:   number
}

function getBarInfo(d: ItemDates, columns: TimelineColumn[]): BarInfo | null {
  if (!d.start_date || !d.end_date || d.start_date > d.end_date) return null
  const first = columns[0]
  const last  = columns[columns.length - 1]
  if (!first || !last) return null
  if (d.end_date < first.date || d.start_date > last.date) return null

  let firstActive = -1
  let lastActive  = -1
  let firstSlot   = -1
  let lastSlot    = -1
  for (let i = 0; i < columns.length; i++) {
    if (isColActive(columns[i], d)) {
      if (firstActive < 0) firstActive = i
      lastActive = i
      if (columns[i].type === 'slot') {
        if (firstSlot < 0) firstSlot = i
        lastSlot = i
      }
    }
  }
  if (firstActive < 0) return null

  const hasLeftClip  = d.start_date < first.date || (d.start_date === first.date && d.start_period === 'pm' && first.type === 'slot' && first.period === 'am' && firstActive === 1)
  const hasRightClip = d.end_date > last.date

  let totalWidthPx = 0
  for (let i = firstActive; i <= lastActive; i++) {
    totalWidthPx += columns[i].type === 'slot' ? SLOT_WIDTH : NON_WORKING_WIDTH
  }

  return { firstSlotIdx: firstSlot, lastSlotIdx: lastSlot, firstActiveIdx: firstActive, lastActiveIdx: lastActive, hasLeftClip, hasRightClip, totalWidthPx }
}

// ── メインコンポーネント ─────────────────────────────────────

export function ScheduleTimeline({
  items, conflictedIds, calendarOptions, onItemClick,
  draftItems, onDraftClick,
  onItemDragComplete, onDraftDragComplete,
}: Props) {
  const options = calendarOptions ?? DEFAULT_CALENDAR
  const today   = todayJST()

  const [viewStart, setViewStart] = useState<string>(() => {
    const allDates = [
      ...items.filter(i => i.start_date).map(i => i.start_date!),
      ...(draftItems ?? []).filter(i => i.start_date).map(i => i.start_date!),
    ].sort()
    const minDate = allDates[0]
    const base = minDate && minDate < addDays(today, 7) ? minDate : today
    return addDays(base, -3)
  })

  const [numDays, setNumDays]     = useState(INIT_NUM_DAYS)
  const [dragState, setDragState] = useState<DragState | null>(null)
  // 休業日にかかる工程の移動先を計算できなかったときの案内（保存はしない）
  const [dragNotice, setDragNotice] = useState<string | null>(null)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const containerRef    = useRef<HTMLDivElement>(null)
  const dragRef         = useRef<DragState | null>(null)
  const didDragRef      = useRef(false)
  const rafRef          = useRef(0)
  const viewStartRef    = useRef(viewStart)
  const optionsRef      = useRef(options)
  const colLayoutRef    = useRef<ColumnLayout[]>([])
  const onItemDragCompleteRef  = useRef(onItemDragComplete)
  const onDraftDragCompleteRef = useRef(onDraftDragComplete)

  useEffect(() => { viewStartRef.current  = viewStart  }, [viewStart])
  useEffect(() => { optionsRef.current    = options    }, [options])
  useEffect(() => { onItemDragCompleteRef.current  = onItemDragComplete  }, [onItemDragComplete])
  useEffect(() => { onDraftDragCompleteRef.current = onDraftDragComplete }, [onDraftDragComplete])

  useEffect(() => () => { if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current) }, [])

  // 表示日数：登録済みの工程・AI 工程案の最後の日＋予備日数まで（工程の追加・編集・保存したドラッグ・AI 工程案の生成で props が
  // 変わると自動で伸びる）。上限 TIMELINE_MAX_DAYS。列は右に足すだけなので、スクロール位置は変わらない
  const requiredDays = useMemo(
    () => getRequiredTimelineDays(viewStart, [...items, ...(draftItems ?? [])]),
    [viewStart, items, draftItems],
  )
  const displayDays = getTimelineDays(numDays, requiredDays)
  // 一度広げた表示日数は保つ（最後の工程の短縮・削除・AI 工程案の破棄・保存失敗による元の日程への復元で
  // requiredDays が減っても、表示期間を縮めてスクロール位置を戻さない）。上限は getTimelineDays が守る。
  // レンダー中の state 更新（React が確定前に描き直すので、縮んだ表示は一度も出ない）
  if (displayDays > numDays) setNumDays(displayDays)
  const displayDaysRef = useRef(displayDays)
  useEffect(() => { displayDaysRef.current = displayDays }, [displayDays])

  /** 右端の近くまでスクロールしたら日数を増やす（ドラッグ中の自動スクロール・通常の横スクロールの両方） */
  const extendIfNearRightEdge = useCallback((el: HTMLElement) => {
    if (displayDaysRef.current >= TIMELINE_MAX_DAYS) return
    if (el.scrollLeft + el.clientWidth > el.scrollWidth - EXTEND_ZONE) {
      setNumDays(Math.min(TIMELINE_MAX_DAYS, displayDaysRef.current + EXTEND_DAYS))
    }
  }, [])

  const columns = useMemo(
    () => getTimelineColumns(viewStart, displayDays, options),
    [viewStart, displayDays, options],
  )
  const totalWidth = useMemo(() => getTimelineTotalWidth(columns), [columns])

  // colLayoutRef はレンダーごとに同期更新（1フレーム遅延なし）
  // useEffect に移すとドラッグ中の座標計算に1フレームのズレが生じるため意図的な設計。
  // eslint-disable-next-line react-hooks/refs
  colLayoutRef.current = useMemo(() => buildColumnLayout(columns), [columns])

  // ResizeObserver でコンテナ幅に応じて numDays を拡大
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const obs = new ResizeObserver(([entry]) => {
      const avail = entry.contentRect.width - LEFT_WIDTH
      const needed = Math.ceil(avail / SLOT_WIDTH / 2) * 2 + 30
      setNumDays(n => Math.min(TIMELINE_MAX_DAYS, Math.max(n, needed)))
    })
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  // ── ポインター位置 → 移動量・移動先（ds を更新し、変わったら true） ──
  const syncPointer = useCallback((ds: DragState, clientX: number, clientY: number): boolean => {
    const el = containerRef.current
    const { delta, targetDate } = el ? readPointer(ds, clientX, el, colLayoutRef.current) : { delta: 0, targetDate: null }
    const didMove = Math.abs(clientX - ds.startPointerX) >= 4
    const changed = delta !== ds.currentDeltaSlots || didMove !== ds.didMove || targetDate !== ds.targetDate
    ds.targetDate        = targetDate
    ds.currentDeltaSlots = delta
    ds.didMove           = didMove
    ds.currentPointerX   = clientX
    ds.currentPointerY   = clientY
    return changed
  }, [])

  // ── 自動スクロール（drag中） ────────────────────────────────
  const stopAutoPan = useCallback(() => {
    cancelAnimationFrame(rafRef.current)
  }, [])

  const startAutoPan = useCallback(() => {
    const pan = () => {
      const ds = dragRef.current
      const el = containerRef.current
      if (!ds || !el) return
      const rect     = el.getBoundingClientRect()
      const relLeft  = ds.currentPointerX - rect.left - LEFT_WIDTH
      const relRight = rect.right - ds.currentPointerX
      const before = el.scrollLeft
      if (relLeft > 0 && relLeft < AUTO_PAN_ZONE) {
        el.scrollLeft -= AUTO_PAN_SPEE * (1 - relLeft / AUTO_PAN_ZONE)
      } else if (relRight < AUTO_PAN_ZONE) {
        el.scrollLeft += AUTO_PAN_SPEE * (1 - relRight / AUTO_PAN_ZONE)
        // 右端に近づいたら日数を増やす（上限あり）
        extendIfNearRightEdge(el)
      }
      // マウスを止めたままでも、スクロールでポインターの下の日付は変わる → 移動量・移動先とプレビューを更新する
      if (el.scrollLeft !== before && syncPointer(ds, ds.currentPointerX, ds.currentPointerY)) setDragState({ ...ds })
      rafRef.current = requestAnimationFrame(pan)
    }
    rafRef.current = requestAnimationFrame(pan)
  }, [syncPointer, extendIfNearRightEdge])

  // ── Window ポインターハンドラ ─────────────────────────────────
  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const ds = dragRef.current
      if (!ds) return
      // タイムライン絶対座標でスロットを特定し、working slot の差を移動量とする
      // （scroll 前後・休業日列横断・auto-pan すべてで正確。readPointer を参照）
      if (syncPointer(ds, e.clientX, e.clientY)) setDragState({ ...ds })
    }

    const onPointerUp = (e: PointerEvent) => {
      const ds = dragRef.current
      if (!ds) return
      stopAutoPan()
      // 離した瞬間のポインター位置・スクロール位置で移動先を確かめ直す（最後の pointermove 以降の自動スクロールも反映）
      syncPointer(ds, e.clientX, e.clientY)
      dragRef.current = null
      setDragState(null)
      document.body.style.userSelect = ''

      if (!ds.didMove) return
      if (ds.nonWorking?.allOff ? ds.targetDate === null : ds.currentDeltaSlots === 0) return

      didDragRef.current = true
      setTimeout(() => { didDragRef.current = false }, 100)

      // 休業日にかかる工程：計算結果を保証できない（探索の上限・長すぎる工程など）ときは保存せず、元の工程のまま
      const nw = computeNonWorkingDrag(ds.originalDates, ds, optionsRef.current)
      if (nw && !nw.ok) {
        if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
        setDragNotice('移動先の日程を計算できなかったため、移動しませんでした（長い休業期間・期間の長い工程）。編集画面で日付を指定してください。')
        noticeTimerRef.current = setTimeout(() => setDragNotice(null), 6000)
        return
      }

      const rawDates     = applyDrag(ds.originalDates, ds, optionsRef.current)
      const snappedDates = snapDates(rawDates, ds, ds.originalDates, optionsRef.current)
      // 休業日にかかる工程で、結果が元と同じなら保存しない（通常の工程の扱いは従来どおり）
      if (ds.nonWorking && sameDates(snappedDates, ds.originalDates)) return

      if (ds.isDraft) {
        onDraftDragCompleteRef.current?.(ds.itemId, snappedDates)
      } else {
        void onItemDragCompleteRef.current?.(ds.itemId, snappedDates)
      }
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup',   onPointerUp)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup',   onPointerUp)
    }
  }, [stopAutoPan, syncPointer])

  const startDrag = useCallback((
    e: React.PointerEvent,
    itemId: string,
    isDraft: boolean,
    originalDates: ItemDates,
    type: DragType,
  ) => {
    e.preventDefault()
    document.body.style.userSelect = 'none'

    // drag 開始時のworking slot ordinalを記録（タイムライン絶対座標系）
    const el = containerRef.current
    let startWorkingSlotIndex: number | null = null
    if (el) {
      const rect = el.getBoundingClientRect()
      const timelineX = (e.clientX - rect.left - LEFT_WIDTH) + el.scrollLeft
      startWorkingSlotIndex = pointerXToSlot(timelineX, colLayoutRef.current)?.workingSlotIndex ?? null
    }

    const ds: DragState = {
      itemId, isDraft, type,
      startPointerX:        e.clientX,
      currentPointerX:      e.clientX,
      currentPointerY:      e.clientY,
      originalDates,
      viewStart:            viewStartRef.current,
      startWorkingSlotIndex,
      currentDeltaSlots:    0,
      didMove:              false,
      nonWorking:           (() => {
        const info = getNonWorkingInfo(originalDates, optionsRef.current)
        return info && (info.allOff || touchesNonWorking(info)) ? info : null
      })(),
      targetDate:           null,
    }
    dragRef.current = ds
    setDragState({ ...ds })
    startAutoPan()
  }, [startAutoPan])

  // ── ライブ重複チェック ────────────────────────────────────────
  const liveConflictIds: Set<string> = (() => {
    if (!dragState) return conflictedIds
    const ci = items.map(item => {
      const eff = getEffectiveDates(makeDates(item), item.id, dragState, options)
      return { id: item.id, vendor_name: item.vendor_name ?? null, start_date: eff.start_date, end_date: eff.end_date }
    })
    const cd = (draftItems ?? []).map(d => {
      const eff = getEffectiveDates(makeDraftDates(d), d._draft_id, dragState, options)
      return { id: d._draft_id, vendor_name: d.vendor_name ?? null, start_date: eff.start_date, end_date: eff.end_date }
    })
    return detectConflictIds([...ci, ...cd])
  })()

  const hasDraft = (draftItems ?? []).length > 0

  // ── 今日へスクロール ──────────────────────────────────────────
  const scrollToToday = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    setViewStart(addDays(today, -3))
    el.scrollLeft = 0
  }, [today])

  if (items.length === 0 && !hasDraft) {
    return (
      <div style={{
        textAlign: 'center', padding: '48px 24px', color: '#94A3B8', fontSize: 14,
        border: '2px dashed #E2E8F0', borderRadius: 12, margin: '0 20px 20px',
      }}>
        <p style={{ margin: 0 }}>工程がまだありません</p>
        <p style={{ margin: '8px 0 0', fontSize: 13 }}>「工程を追加」または「✨ AIで工程案を作る」で工程を登録できます</p>
      </div>
    )
  }

  const viewEnd = columns[columns.length - 1]?.date ?? viewStart
  // 上限で工程の最後まで表示できないときの最後の日（案内用）
  const lastDateBeyondView = (() => {
    let last: string | null = null
    for (const i of [...items, ...(draftItems ?? [])]) {
      const d = i.end_date || i.start_date
      if (d && (!last || d > last)) last = d
    }
    return last && last > viewEnd ? last : null
  })()

  return (
    <div style={{ padding: '0 20px 20px' }}>
      {/* ナビゲーション */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 0 12px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', border: '1px solid #E2E8F0', borderRadius: 6, overflow: 'hidden' }}>
          <button onClick={() => setViewStart(s => addDays(s, -7))} style={navBtnStyle}>← 前週</button>
          <button onClick={scrollToToday} style={{ ...navBtnStyle, borderLeft: '1px solid #E2E8F0', borderRight: '1px solid #E2E8F0' }}>今日</button>
          <button onClick={() => setViewStart(s => addDays(s,  7))} style={navBtnStyle}>次週 →</button>
        </div>
        <span style={{ fontSize: 12, color: '#64748B' }}>
          {formatRangeLabel(viewStart, viewEnd)}
        </span>
        <span style={{ fontSize: 11, color: '#94A3B8', marginLeft: 4 }}>
          バーをドラッグして移動・両端で長さ変更
        </span>
        {lastDateBeyondView && (
          <span style={{ fontSize: 11, color: '#64748B' }}>
            表示は最大 {TIMELINE_MAX_DAYS} 日です。{lastDateBeyondView.slice(0, 4)}/{lastDateBeyondView.slice(5).replace('-', '/')} までの続きは「次週 →」で表示できます
          </span>
        )}
        {dragNotice && (
          <span role="alert" style={{ fontSize: 12, fontWeight: 600, color: '#B45309' }}>⚠ {dragNotice}</span>
        )}
      </div>

      {/* 凡例（表示中の工程にある工種だけ） */}
      <CategoryLegend
        // 色を指定した工程は工種の色を使わないので、凡例の工種には数えない
        categories={[...items.filter(i => !isValidBarColor(i.bar_color)).map(i => i.category), ...(draftItems ?? []).map(d => d.category)]}
        hasCustomColor={items.some(i => isValidBarColor(i.bar_color))}
        hasDraft={hasDraft}
        hasDelayed={items.some(i => i.status === 'delayed')}
      />

      {/* 工程表テーブル */}
      <div
        ref={containerRef}
        onScroll={e => extendIfNearRightEdge(e.currentTarget)}
        style={{ overflowX: 'auto', borderRadius: 10, border: '1px solid #E8ECF6' }}
      >
        <table style={{
          borderCollapse: 'collapse', tableLayout: 'fixed',
          width: LEFT_WIDTH + totalWidth,
          background: '#FFF', fontSize: 12,
        }}>
          <colgroup>
            <col style={{ width: LEFT_WIDTH }} />
            {columns.map((col, i) => (
              <col key={i} style={{ width: col.type === 'slot' ? SLOT_WIDTH : NON_WORKING_WIDTH }} />
            ))}
          </colgroup>

          <TimelineHeader columns={columns} today={today} />

          <tbody>
            {items.map(item => {
              const origDates  = makeDates(item)
              const effDates   = getEffectiveDates(origDates, item.id, dragState, options)
              const barInfo    = getBarInfo(effDates, columns)
              // 有効な指定色 → 工種の色 → 未分類の既定色（遅延・休業日・重複・AI 案の表示はこの上に重ねる）
              const palette    = getBarPalette(item.category, item.bar_color)
              const status     = STATUS_CHIP[item.status] ?? STATUS_CHIP.planned
              const statusLabel = STATUS_LABELS[item.status] ?? item.status
              const isConflict = liveConflictIds.has(item.id)
              const isDragging = dragState?.itemId === item.id && !dragState.isDraft && dragState.didMove
              const offNote    = nonWorkingNote(getNonWorkingInfo(origDates, options))

              return (
                <tr key={item.id} style={{ borderBottom: '1px solid #EEF1F6' }}>
                  <td style={stickyTd} onClick={() => {
                    if (didDragRef.current) { didDragRef.current = false; return }
                    onItemClick(item)
                  }} title={buildBarTooltip({ name: item.name, category: item.category, vendorName: item.vendor_name, statusLabel, memo: item.memo, conflicted: isConflict, note: offNote })}>
                    <RowHeader
                      name={item.name} nameColor="#1e3a5f"
                      vendorName={item.vendor_name} category={item.category} palette={palette}
                      chipLabel={statusLabel} chip={status} conflicted={isConflict} offNote={offNote}
                    />
                  </td>
                  <BarCellsRow
                    source={item}
                    columns={columns} today={today} effDates={effDates}
                    barInfo={barInfo} isDragging={isDragging} isDraft={false}
                    palette={palette} delayed={item.status === 'delayed'}
                    label={item.name} vendorName={item.vendor_name} memo={item.memo}
                    tooltip={buildBarTooltip({
                      name: item.name, category: item.category, vendorName: item.vendor_name, statusLabel,
                      start: formatDates(effDates, 'start'), end: formatDates(effDates, 'end'), memo: item.memo, conflicted: isConflict, note: offNote,
                    })}
                    conflicted={isConflict} itemId={item.id} originalDates={origDates}
                    didDragRef={didDragRef} startDragFn={startDrag} options={options}
                    onClickFn={() => onItemClick(item)}
                  />
                </tr>
              )
            })}

            {(draftItems ?? []).map(item => {
              const origDates  = makeDraftDates(item)
              const effDates   = getEffectiveDates(origDates, item._draft_id, dragState, options)
              const barInfo    = getBarInfo(effDates, columns)
              const palette    = getCategoryPalette(item.category)
              const isConflict = liveConflictIds.has(item._draft_id)
              const isDragging = dragState?.itemId === item._draft_id && dragState.isDraft && dragState.didMove
              const offNote    = nonWorkingNote(getNonWorkingInfo(origDates, options))

              return (
                <tr key={item._draft_id} style={{ borderBottom: '1px solid #EEF1F6' }}>
                  <td style={{ ...stickyTd, background: '#F0F9FF' }} onClick={() => {
                    if (didDragRef.current) { didDragRef.current = false; return }
                    onDraftClick?.(item)
                  }} title={buildBarTooltip({ name: item.name, isDraft: true, category: item.category, vendorName: item.vendor_name, memo: item.memo, conflicted: isConflict, note: offNote })}>
                    <RowHeader
                      name={item.name} nameColor="#0369A1"
                      vendorName={item.vendor_name} category={item.category} palette={palette}
                      chipLabel="AI案" chip={DRAFT_CHIP} conflicted={isConflict} offNote={offNote}
                    />
                  </td>
                  <BarCellsRow
                    source={item}
                    columns={columns} today={today} effDates={effDates}
                    barInfo={barInfo} isDragging={isDragging} isDraft={true}
                    palette={palette} delayed={false}
                    label={item.name} vendorName={item.vendor_name} memo={item.memo}
                    tooltip={buildBarTooltip({
                      name: item.name, isDraft: true, category: item.category, vendorName: item.vendor_name,
                      start: formatDates(effDates, 'start'), end: formatDates(effDates, 'end'), memo: item.memo, conflicted: isConflict, note: offNote,
                    })}
                    conflicted={isConflict} itemId={item._draft_id} originalDates={origDates}
                    didDragRef={didDragRef} startDragFn={startDrag} options={options}
                    onClickFn={() => onDraftClick?.(item)}
                  />
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {/* ドラッグ中ツールチップ */}
      {dragState?.didMove && (() => {
        const eff = applyDrag(dragState.originalDates, dragState, options)
        const typeLabel = dragState.type === 'move' ? '移動'
          : dragState.type === 'resize-start' ? '開始を変更' : '終了を変更'
        return (
          <div style={{
            position: 'fixed',
            left: dragState.currentPointerX + 14,
            top:  dragState.currentPointerY - 30,
            background: 'rgba(15,23,42,0.82)', color: '#FFF',
            fontSize: 11, fontWeight: 600, padding: '4px 10px', borderRadius: 6,
            pointerEvents: 'none', zIndex: 9999, whiteSpace: 'nowrap',
          }}>
            {typeLabel}: {eff.start_date.slice(5).replace('-', '/')} {eff.start_period.toUpperCase()} 〜 {eff.end_date.slice(5).replace('-', '/')} {eff.end_period.toUpperCase()}
          </div>
        )
      })()}
    </div>
  )
}

// ── 凡例 ───────────────────────────────────────────────────

function CategoryLegend({ categories, hasDraft, hasDelayed, hasCustomColor = false }: {
  categories:      Array<string | null | undefined>
  hasDraft:        boolean
  hasDelayed:      boolean
  hasCustomColor?: boolean
}) {
  const known = new Set<string>()
  let hasOther = false
  for (const c of categories) {
    const n = normalizeCategory(c)
    if (n) known.add(n)
    else hasOther = true
  }
  const entries: Array<{ label: string; palette: BarPalette }> = [...known].map(k => ({ label: k, palette: getCategoryPalette(k) }))
  if (hasOther) entries.push({ label: '未分類・その他', palette: DEFAULT_PALETTE })
  if (entries.length === 0 && !hasDraft && !hasDelayed && !hasCustomColor) return null

  return (
    <div aria-label="工種の色分け" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 12px', margin: '0 0 10px', fontSize: 11, color: '#475569' }}>
      {entries.map(({ label, palette }) => (
        <span key={label} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 14, height: 10, borderRadius: 3, background: palette.bg, border: `1px solid ${palette.border}`, boxShadow: `inset 3px 0 0 ${palette.accent}` }} />
          {label}
        </span>
      ))}
      {hasDraft && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 14, height: 10, borderRadius: 3, border: '1.5px dashed #64748B' }} />
          点線＝AI工程案（未採用）
        </span>
      )}
      {hasDelayed && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 14, height: 10, borderRadius: 3, border: `2px solid ${DELAYED_COLOR}` }} />
          赤枠＝遅延
        </span>
      )}
      {hasCustomColor && (
        <span style={{ color: '#64748B' }}>色を指定した工程は指定の色で表示（工種の色とは別）</span>
      )}
    </div>
  )
}

// ── 左列（工程名・業者名・状態） ──────────────────────────────

function RowHeader({ name, nameColor, vendorName, category, palette, chipLabel, chip, conflicted, offNote }: {
  name:       string
  nameColor:  string
  vendorName: string | null | undefined
  category:   string | null | undefined
  palette:    BarPalette
  chipLabel:  string
  chip:       { bg: string; text: string }
  conflicted: boolean
  offNote?:   string | null
}) {
  const vendor = (vendorName ?? '').trim()
  const cat    = (category ?? '').trim()
  return (
    <div style={{ display: 'flex', alignItems: 'stretch', gap: 7, minWidth: 0 }}>
      {/* 工種の色（バーと同じ） */}
      <span aria-hidden style={{ width: 4, flexShrink: 0, borderRadius: 2, background: palette.accent }} />
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
          {conflicted && <span title="同じ業者の工程と日程が重なっています" style={{ color: '#D97706', fontSize: 12, flexShrink: 0 }}>⚠</span>}
          <span style={{ fontSize: 13, fontWeight: 600, color: nameColor, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', lineHeight: 1.3 }}>{name}</span>
        </div>
        <div style={{
          fontSize: 12, lineHeight: 1.35, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          color: vendor ? '#334155' : '#94A3B8', fontWeight: vendor ? 500 : 400,
        }}>
          {vendor || '業者未定'}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 2, minWidth: 0 }}>
          <span style={{ flexShrink: 0, fontSize: 10, fontWeight: 600, padding: '1px 5px', borderRadius: 4, background: chip.bg, color: chip.text, lineHeight: 1.4 }}>
            {chipLabel}
          </span>
          {offNote && (
            <span style={{ flexShrink: 0, fontSize: 10, fontWeight: 600, padding: '1px 5px', borderRadius: 4, background: '#FEF3C7', color: '#92400E', lineHeight: 1.4 }}>
              {offNote}
            </span>
          )}
          {cat && (
            <span style={{ fontSize: 10, color: '#64748B', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{cat}</span>
          )}
        </div>
      </div>
    </div>
  )
}

// ── BarCells コンポーネント ────────────────────────────────────

function BarCells({
  columns, today, effDates, barInfo, isDragging, isDraft,
  palette, delayed, label, vendorName, memo, tooltip, conflicted, itemId, originalDates,
  didDragRef, startDragFn, onClickFn, options,
}: {
  columns:       TimelineColumn[]
  today:         string
  effDates:      ItemDates
  barInfo:       BarInfo | null
  isDragging:    boolean
  isDraft:       boolean
  palette:       BarPalette
  delayed:       boolean
  label:         string
  vendorName:    string | null | undefined
  memo:          string | null | undefined
  tooltip:       string
  conflicted:    boolean
  itemId:        string
  originalDates: ItemDates
  didDragRef:    React.MutableRefObject<boolean>
  startDragFn:   (e: React.PointerEvent, id: string, isDraft: boolean, orig: ItemDates, type: DragType) => void
  onClickFn:     () => void
  options:       ScheduleCalendarOptions
}) {
  // バーの文字は最初の稼働列から書く（開始が休業日のとき、12px の休業日の列とリサイズのつまみに重ねない）。
  // 稼働列が無い工程（休業日だけ）は最初の列。開始が稼働列にある工程は従来どおり最初の列
  const labelIdx    = barInfo ? (barInfo.firstSlotIdx >= 0 ? barInfo.firstSlotIdx : barInfo.firstActiveIdx) : -1
  let labelOffsetPx = 0
  if (barInfo) {
    for (let i = barInfo.firstActiveIdx; i < labelIdx; i++) labelOffsetPx += columns[i].type === 'slot' ? SLOT_WIDTH : NON_WORKING_WIDTH
  }
  const plan = barInfo ? planBarLabel(barInfo.totalWidthPx - labelOffsetPx, vendorName, memo) : null
  // 開始・終了が休業日、または休業日だけの工程（ドラッグ中は移動先の日程で判定）
  const off        = getNonWorkingInfo(effDates, options)
  const offFlagged = off !== null && (off.allOff || off.startOff || off.endOff)
  // 枠：AI 案は点線、遅延は赤の太線、それ以外は工種の色
  const borderColor = delayed ? DELAYED_COLOR : palette.border
  const bs          = isDraft ? '1.5px dashed' : delayed ? '2px solid' : '1px solid'
  const barBg       = isDraft ? withAlpha(palette.bg, 0.6) : palette.bg
  // 休業日の列では背景を薄くし、作業しない日であることを示す（バーは途切れさせない）
  const barBgOff    = withAlpha(palette.bg, isDraft ? 0.35 : 0.5)

  return (
    <>
      {columns.map((col, colIdx) => {
        const active    = barInfo !== null && isColActive(col, effDates)
        const isStart   = barInfo !== null && colIdx === barInfo.firstActiveIdx
        const isEnd     = barInfo !== null && colIdx === barInfo.lastActiveIdx
        // リサイズのつまみは、ビュー内の最初／最後の稼働列に出す（開始・終了が休業日でも、隣の稼働日から伸縮できる）。
        // 開始・終了が稼働スロット上の工程では、従来の「開始スロット／終了スロットの列」と同じ列になる
        const isActualStart = barInfo !== null && colIdx === barInfo.firstSlotIdx && !barInfo.hasLeftClip
        const isActualEnd   = barInfo !== null && colIdx === barInfo.lastSlotIdx  && !barInfo.hasRightClip
        // 休業日にかかる工程の、休業日の部分は斜線と橙の枠で示す
        const offSegment    = offFlagged && col.type === 'non-working'

        const isToday   = col.date === today
        const dow       = new Date(col.date + 'T12:00:00Z').getUTCDay()
        const isWeekend = dow === 0 || dow === 6
        const bgCell    = col.type === 'non-working' ? '#F3F4F6'
          : isToday   ? '#FFFBEB'
          : isWeekend ? '#F9FAFB' : undefined
        const colW      = col.type === 'slot' ? SLOT_WIDTH : NON_WORKING_WIDTH

        // 角丸（表示期間の端で切れている側は角を付けない）
        const leftRound  = isStart && !barInfo?.hasLeftClip
        const rightRound = isEnd   && !barInfo?.hasRightClip
        const radius = leftRound && rightRound ? '6px'
          : leftRound  ? '6px 0 0 6px'
          : rightRound ? '0 6px 6px 0' : '0'

        return (
          <td
            key={colIdx}
            style={{
              padding: 0, height: ROW_HEIGHT,
              width: colW,
              background: bgCell,
              borderLeft: (col.type === 'slot' && col.period === 'am') ? '1px solid #E8ECF6' : undefined,
              position: 'relative',
            }}
          >
            {active && (
              <div
                // 休業日の列の部分もクリック・ドラッグできる（休業日だけの工程が操作できなくならないように）
                onPointerDown={e => {
                  if (didDragRef.current) return
                  startDragFn(e, itemId, isDraft, originalDates, 'move')
                }}
                onClick={() => {
                  if (didDragRef.current) { didDragRef.current = false; return }
                  onClickFn()
                }}
                title={isDragging ? undefined : tooltip}
                style={{
                  position: 'absolute', top: BAR_INSET, bottom: BAR_INSET,
                  left:  isStart ? 2 : 0,
                  right: isEnd   ? 2 : 0,
                  background: offSegment
                    ? `repeating-linear-gradient(135deg, ${withAlpha(palette.bg, 0.9)} 0 3px, ${withAlpha(OFF_DAY_COLOR, 0.45)} 3px 5px)`
                    : col.type === 'non-working' ? barBgOff : barBg,
                  borderTop:    `${offSegment ? '2px solid' : bs} ${offSegment ? OFF_DAY_COLOR : borderColor}`,
                  borderBottom: `${offSegment ? '2px solid' : bs} ${offSegment ? OFF_DAY_COLOR : borderColor}`,
                  borderLeft:   isStart ? `${offSegment ? '2px solid' : bs} ${offSegment ? OFF_DAY_COLOR : borderColor}` : undefined,
                  borderRight:  isEnd   ? `${offSegment ? '2px solid' : bs} ${offSegment ? OFF_DAY_COLOR : borderColor}` : undefined,
                  borderRadius: radius,
                  cursor: isDragging ? 'grabbing' : 'grab',
                  opacity: isDragging ? 0.8 : 1,
                  boxShadow: isDragging ? '0 3px 10px rgba(0,0,0,0.15)' : undefined,
                  overflow: 'visible',
                  touchAction: 'none',
                  userSelect: 'none',
                }}
              >
                {/* 左リサイズハンドル（工種の色の帯を兼ねる） */}
                {isActualStart && col.type === 'slot' && (
                  <div
                    onPointerDown={e => {
                      e.stopPropagation()
                      if (didDragRef.current) return
                      startDragFn(e, itemId, isDraft, originalDates, 'resize-start')
                    }}
                    title="開始をリサイズ"
                    style={{
                      position: 'absolute', left: 0, top: 0, bottom: 0, width: 7,
                      cursor: 'ew-resize', borderRadius: '5px 0 0 5px',
                      background: withAlpha(palette.accent, isDraft ? 0.45 : 0.75), zIndex: 1, touchAction: 'none',
                    }}
                  />
                )}

                {/* バーの文字（最初に見えている列に置き、バーの幅で切る。クリック・ドラッグは下のバーが受ける） */}
                {colIdx === labelIdx && plan && (
                  <div style={{
                    position: 'absolute', left: BAR_LABEL_PADDING_LEFT - (isStart ? 2 : 0), top: 0, bottom: 0,
                    width: plan.widthPx,
                    display: 'flex', flexDirection: 'column', justifyContent: 'center',
                    overflow: 'hidden', pointerEvents: 'none', zIndex: 1,
                    color: palette.text, lineHeight: 1.3,
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 3, minWidth: 0, whiteSpace: 'nowrap' }}>
                      {barInfo!.hasLeftClip && <span aria-hidden style={{ flexShrink: 0, fontSize: 10, opacity: 0.6 }}>◀</span>}
                      {conflicted && <span style={{ flexShrink: 0, fontSize: 11, color: '#B45309' }}>⚠</span>}
                      {plan.showName && (
                        <span style={{ fontSize: 12, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
                          {isDraft ? '✨ ' : ''}{label}
                        </span>
                      )}
                      {delayed && plan.widthPx >= 70 && (
                        <span style={{ flexShrink: 0, fontSize: 10, fontWeight: 700, color: '#FFF', background: DELAYED_COLOR, borderRadius: 3, padding: '0 4px', lineHeight: 1.5 }}>遅延</span>
                      )}
                    </div>
                    {(plan.showVendor || plan.showMemo) && (
                      <div style={{ fontSize: 11, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
                        {plan.showVendor && <span style={{ fontWeight: 600 }}>{(vendorName ?? '').trim()}</span>}
                        {plan.showVendor && plan.showMemo && <span style={{ opacity: 0.45 }}>{'　'}</span>}
                        {plan.showMemo && <span style={{ fontWeight: 400, opacity: 0.85 }}>{plan.memo}</span>}
                      </div>
                    )}
                  </div>
                )}

                {/* 休業日だけの工程：細い列の右に注意を出す（同じ行の空いた部分。クリック・ドラッグは受けない） */}
                {isStart && off?.allOff && (
                  <span style={{
                    position: 'absolute', left: (barInfo?.totalWidthPx ?? 0) + 2, top: 0, bottom: 0,
                    display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap',
                    fontSize: 11, fontWeight: 600, color: '#92400E', pointerEvents: 'none', zIndex: 1,
                  }}>
                    ◀ 休業日の工程（ドラッグで稼働日へ移動）
                  </span>
                )}

                {/* 表示期間の右端で切れている */}
                {isEnd && barInfo!.hasRightClip && (
                  <span aria-hidden style={{
                    position: 'absolute', right: 2, top: 0, bottom: 0, display: 'flex', alignItems: 'center',
                    fontSize: 10, color: palette.text, opacity: 0.6, pointerEvents: 'none', zIndex: 1,
                  }}>▶</span>
                )}

                {/* 右リサイズハンドル */}
                {isActualEnd && col.type === 'slot' && (
                  <div
                    onPointerDown={e => {
                      e.stopPropagation()
                      if (didDragRef.current) return
                      startDragFn(e, itemId, isDraft, originalDates, 'resize-end')
                    }}
                    title="終了をリサイズ"
                    style={{
                      position: 'absolute', right: 0, top: 0, bottom: 0, width: 7,
                      cursor: 'ew-resize', borderRadius: '0 5px 5px 0',
                      background: withAlpha(palette.accent, isDraft ? 0.3 : 0.45), zIndex: 1, touchAction: 'none',
                    }}
                  />
                )}
              </div>
            )}
          </td>
        )
      })}
    </>
  )
}

// ── 日付ヘッダー（表示期間・今日が変わらない限り描き直さない。ドラッグ中の描き直しを減らす） ──────

const TimelineHeader = memo(function TimelineHeader({ columns, today }: { columns: TimelineColumn[]; today: string }) {
  const dateGroups: Array<{ date: string; colSpan: number; isNonWorking: boolean }> = []
  for (const col of columns) {
    const last = dateGroups[dateGroups.length - 1]
    if (last && last.date === col.date) {
      last.colSpan++
    } else {
      dateGroups.push({ date: col.date, colSpan: 1, isNonWorking: col.type === 'non-working' })
    }
  }
  return (
    <thead>
      {/* 日付ヘッダー行 */}
      <tr style={{ background: '#F8FAFC' }}>
        <th style={stickyTh}><span style={{ fontSize: 11, color: '#94A3B8' }}>工程 / 業者</span></th>
        {dateGroups.map(({ date, colSpan, isNonWorking }) => {
          const dt      = new Date(date + 'T12:00:00Z')
          const m       = dt.getUTCMonth() + 1
          const day     = dt.getUTCDate()
          const dow     = DOW_JA[dt.getUTCDay()]
          const isToday = date === today
          const isWeekend = dt.getUTCDay() === 0 || dt.getUTCDay() === 6

          return (
            <th key={date} colSpan={colSpan} style={{
              ...dateHeaderStyle,
              background: isNonWorking ? '#F3F4F6'
                : isToday  ? '#FFF7ED'
                : isWeekend ? '#F9FAFB' : '#F8FAFC',
              color: isNonWorking ? '#9CA3AF'
                : isToday ? '#C2410C'
                : isWeekend ? '#94A3B8' : '#374151',
              fontWeight: isToday ? 700 : 500,
              fontSize: isNonWorking ? 9 : 11,
            }}>
              {isNonWorking ? (
                <span>休</span>
              ) : (
                <>
                  {isToday && <div style={{ fontSize: 9, color: '#F59E0B', marginBottom: 1, lineHeight: 1 }}>今日</div>}
                  <div>{m}/{day}</div>
                  <div style={{ fontSize: 10, opacity: 0.75 }}>({dow})</div>
                </>
              )}
            </th>
          )
        })}
      </tr>

      {/* AM/PM サブヘッダー行 */}
      <tr style={{ background: '#F8FAFC' }}>
        <th style={stickySubTh}></th>
        {columns.map((col, i) => {
          if (col.type === 'non-working') {
            return <th key={i} style={{ ...ampmStyle, background: '#F3F4F6', width: NON_WORKING_WIDTH }} />
          }
          const isToday   = col.date === today
          const dt        = new Date(col.date + 'T12:00:00Z')
          const isWeekend = dt.getUTCDay() === 0 || dt.getUTCDay() === 6
          const bg = isToday ? '#FFFBEB' : isWeekend ? '#F9FAFB' : '#FFF'
          return (
            <th key={i} style={{
              ...ampmStyle, background: bg, width: SLOT_WIDTH,
              borderLeft: col.period === 'am' ? '1px solid #E8ECF6' : undefined,
            }}>
              {col.period.toUpperCase()}
            </th>
          )
        })}
      </tr>
    </thead>
  )
})

// ── 行のバーの再描画を減らす ──────────────────────────────────
// 表示期間が長いと 1 行に数百列のセルがある。ドラッグ中はポインターが動くたびに工程表全体が描き直されるため、
// 中身が変わっていない行（ドラッグしていない工程）は描き直さない。
// 比較は値で行い、クリック時の onClickFn は工程そのもの（source）の参照で代える：
// 工程が保存・編集されると ScheduleTab の state で新しいオブジェクトになるので、そのときは必ず描き直す。
type BarCellsProps = Parameters<typeof BarCells>[0] & { source: object }

function sameBarInfo(a: BarInfo | null, b: BarInfo | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.firstSlotIdx === b.firstSlotIdx && a.lastSlotIdx === b.lastSlotIdx
    && a.firstActiveIdx === b.firstActiveIdx && a.lastActiveIdx === b.lastActiveIdx
    && a.hasLeftClip === b.hasLeftClip && a.hasRightClip === b.hasRightClip && a.totalWidthPx === b.totalWidthPx
}

const BarCellsRow = memo(function BarCellsRow({ source: _source, ...props }: BarCellsProps) {
  void _source
  return <BarCells {...props} />
}, (a, b) =>
  a.source === b.source
  && a.columns === b.columns && a.today === b.today && a.options === b.options
  && sameDates(a.effDates, b.effDates) && sameDates(a.originalDates, b.originalDates) && sameBarInfo(a.barInfo, b.barInfo)
  && a.isDragging === b.isDragging && a.isDraft === b.isDraft && a.palette === b.palette && a.delayed === b.delayed
  && a.label === b.label && a.vendorName === b.vendorName && a.memo === b.memo && a.tooltip === b.tooltip
  && a.conflicted === b.conflicted && a.itemId === b.itemId
  && a.didDragRef === b.didDragRef && a.startDragFn === b.startDragFn,
)

// ── スタイル定数 ─────────────────────────────────────────────

const navBtnStyle: React.CSSProperties = {
  padding: '6px 12px', background: 'none', border: 'none',
  fontSize: 12, fontWeight: 500, color: '#374151', cursor: 'pointer',
}
const stickyTh: React.CSSProperties = {
  position: 'sticky', left: 0, zIndex: 3,
  width: LEFT_WIDTH, background: '#F8FAFC',
  borderRight: '2px solid #E8ECF6', borderBottom: '1px solid #E8ECF6',
  padding: '8px 10px', textAlign: 'left', fontWeight: 500,
}
const stickySubTh: React.CSSProperties = { ...stickyTh, borderBottom: '1px solid #E8ECF6' }
const stickyTd: React.CSSProperties = {
  position: 'sticky', left: 0, zIndex: 2,
  width: LEFT_WIDTH, background: '#FFF',
  borderRight: '2px solid #E8ECF6',
  padding: '6px 10px 6px 8px', cursor: 'pointer', verticalAlign: 'middle',
}
const dateHeaderStyle: React.CSSProperties = {
  textAlign: 'center', padding: '5px 2px',
  fontSize: 11, fontWeight: 500,
  borderLeft: '1px solid #E8ECF6', borderBottom: '1px solid #E8ECF6',
  verticalAlign: 'bottom', lineHeight: 1.3,
}
const ampmStyle: React.CSSProperties = {
  textAlign: 'center', fontSize: 9, fontWeight: 500,
  color: '#94A3B8', padding: '3px 0',
  borderBottom: '1px solid #E8ECF6', letterSpacing: '0.02em',
}
