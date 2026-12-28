// @vitest-environment jsdom
/**
 * 休業日にかかる工程がタイムライン上で操作できること（クリックで編集・ドラッグで稼働日へ移動・端のリサイズ）。
 * 休業日だけの工程は 12px の細い列にしか表示されず、以前はクリックもドラッグもできなかった。
 * DB・API には接続しない（データはすべて架空）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ScheduleTimeline } from '@/components/projects/ScheduleTimeline'
import type { ScheduleItem } from '@/lib/services/schedule'
import type { AIScheduleDraftItem } from '@/lib/ai/schedule/generate-schedule'
import { buildColumnLayout, getTimelineColumns, type ScheduleCalendarOptions } from '@/lib/services/schedule-slots'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const LEFT_WIDTH = 188
// 日曜と 12/30（個別の休業日）が休業
const OPTIONS: ScheduleCalendarOptions = { nonWorkingWeekdays: [0], nonWorkingDates: ['2026-12-30'] }

const base: Omit<ScheduleItem, 'id' | 'name'> = {
  project_id: 'p1', company_id: 'c1', category: '大工', vendor_name: '架空工務店', assignee: null,
  start_date: null, end_date: null, start_period: 'am', end_period: 'pm', status: 'planned',
  memo: null, sort_order: 0, source: 'manual', estimate_group_id: null, bar_color: null, created_at: '', updated_at: '',
}
const mk = (id: string, name: string, over: Partial<ScheduleItem>): ScheduleItem => ({ ...base, id, name, ...over })

// 今日 = 12/14（月）。最も早い工程 12/16 の 3 日前 = 12/13（日）から表示
const ITEMS: ScheduleItem[] = [
  mk('normal', '架空の通常工程', { start_date: '2026-12-16', end_date: '2026-12-16' }),
  mk('sun1',   '架空の日曜1日',   { start_date: '2026-12-20', end_date: '2026-12-20' }),
  mk('sunhalf', '架空の日曜半日', { start_date: '2026-12-20', start_period: 'pm', end_date: '2026-12-20', end_period: 'pm' }),
  mk('startoff', '架空の開始休み', { start_date: '2026-12-20', end_date: '2026-12-22' }),
  mk('endoff',  '架空の終了休み', { start_date: '2026-12-18', end_date: '2026-12-20' }),
  mk('holiday', '架空の個別休業', { start_date: '2026-12-30', end_date: '2026-12-30' }),
]
const DRAFTS: AIScheduleDraftItem[] = [{
  _draft_id: 'draft-sun', name: '架空のAI案', category: '塗装', vendor_name: null, duration_slots: 2, memo: null,
  estimate_group_id: null, start_date: '2026-12-27', end_date: '2026-12-27', start_period: 'am', end_period: 'pm',
}]

class RO { observe() {} disconnect() {} unobserve() {} }
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-14T03:00:00Z'))
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = RO
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
})

/** タイムラインの見える幅（jsdom は 0 を返すので、スクロール領域に幅と位置を与える） */
const VIEW_WIDTH = 1400

function render(props: Partial<React.ComponentProps<typeof ScheduleTimeline>> = {}) {
  const onItemClick = vi.fn()
  const onDraftClick = vi.fn()
  const onItemDragComplete = vi.fn(async () => {})
  const onDraftDragComplete = vi.fn()
  act(() => {
    root.render(
      <ScheduleTimeline
        items={ITEMS} conflictedIds={new Set()} calendarOptions={OPTIONS} onItemClick={onItemClick}
        draftItems={DRAFTS} onDraftClick={onDraftClick}
        onItemDragComplete={onItemDragComplete} onDraftDragComplete={onDraftDragComplete}
        {...props}
      />,
    )
  })
  const sc = scroller()
  Object.defineProperty(sc, 'clientWidth', { configurable: true, get: () => VIEW_WIDTH })
  // jsdom の scrollWidth は 0。そのままだと自動スクロールの各フレームで「右端に近い」と判定され表示日数を増やし続け、
  // 巨大な表を描き直して CPU を使い切る（並列に動く他のテストが時間切れになる）。十分な幅を返す
  Object.defineProperty(sc, 'scrollWidth', { configurable: true, get: () => 100_000 })
  sc.getBoundingClientRect = () => ({ left: 0, top: 0, right: VIEW_WIDTH, bottom: 400, width: VIEW_WIDTH, height: 400, x: 0, y: 0, toJSON() {} }) as DOMRect
  return { onItemClick, onDraftClick, onItemDragComplete, onDraftDragComplete }
}
const scroller = () => container.querySelector('table')!.parentElement as HTMLDivElement

const rowOf = (name: string) => Array.from(container.querySelectorAll('tbody tr')).find(r => r.querySelector('td')!.textContent!.includes(name)) as HTMLTableRowElement
const segs = (row: HTMLElement) => Array.from(row.querySelectorAll('td > div[title]')) as HTMLDivElement[]
const layout = buildColumnLayout(getTimelineColumns('2026-12-13', 60, OPTIONS))
const slotX = (date: string, period: 'am' | 'pm') => {
  const c = layout.find(l => l.type === 'slot' && l.date === date && l.period === period)!
  return LEFT_WIDTH + c.xStart + 5
}
const offX = (date: string) => {
  const c = layout.find(l => l.type === 'non-working' && l.date === date)!
  return LEFT_WIDTH + c.xStart + 6
}
const fire = (target: EventTarget, type: string, clientX: number) =>
  act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX, clientY: 10 })) })
const drag = (from: EventTarget, x0: number, x1: number) => {
  fire(from, 'pointerdown', x0)
  fire(window, 'pointermove', x1)
  fire(window, 'pointerup', x1)
}

describe('休業日だけの工程', () => {
  it('日曜の 1 日工程：細い列に表示され、クリックで編集を開ける・左列に「休業日のみ」', () => {
    const { onItemClick } = render()
    const row = rowOf('架空の日曜1日')
    const s = segs(row)
    expect(s).toHaveLength(1)
    expect(s[0].parentElement!.style.width).toBe('12px')
    expect(row.querySelector('td')!.textContent).toContain('休業日のみ')
    expect(row.textContent).toContain('休業日の工程（ドラッグで稼働日へ移動）')
    expect(s[0].title).toContain('休業日: 休業日のみ')
    act(() => { s[0].click() })
    expect(onItemClick).toHaveBeenCalledWith(ITEMS[1])
  })

  it('日曜の 1 日工程を稼働日へドラッグ → AM〜PM の 1 日のまま（半日にならない）', () => {
    const { onItemDragComplete } = render()
    drag(segs(rowOf('架空の日曜1日'))[0], offX('2026-12-20'), slotX('2026-12-22', 'pm'))
    expect(onItemDragComplete).toHaveBeenCalledWith('sun1', { start_date: '2026-12-22', start_period: 'am', end_date: '2026-12-22', end_period: 'pm' })
  })

  it('左（過去）へもドラッグできる', () => {
    const { onItemDragComplete } = render()
    drag(segs(rowOf('架空の日曜1日'))[0], offX('2026-12-20'), slotX('2026-12-17', 'am'))
    expect(onItemDragComplete).toHaveBeenCalledWith('sun1', { start_date: '2026-12-17', start_period: 'am', end_date: '2026-12-17', end_period: 'pm' })
  })

  it('日曜の PM 半日工程 → PM の半日のまま', () => {
    const { onItemDragComplete } = render()
    drag(segs(rowOf('架空の日曜半日'))[0], offX('2026-12-20'), slotX('2026-12-22', 'am'))
    expect(onItemDragComplete).toHaveBeenCalledWith('sunhalf', { start_date: '2026-12-22', start_period: 'pm', end_date: '2026-12-22', end_period: 'pm' })
  })

  it('個別の休業日（12/30）の工程も移動できる', () => {
    const { onItemDragComplete } = render()
    drag(segs(rowOf('架空の個別休業'))[0], offX('2026-12-30'), slotX('2026-12-31', 'am'))
    expect(onItemDragComplete).toHaveBeenCalledWith('holiday', { start_date: '2026-12-31', start_period: 'am', end_date: '2026-12-31', end_period: 'pm' })
  })

  it('休業日の列の上で離したら動かさない（既存の日程を勝手に変えない）', () => {
    const { onItemDragComplete } = render()
    drag(segs(rowOf('架空の日曜1日'))[0], offX('2026-12-20'), offX('2026-12-27'))
    expect(onItemDragComplete).not.toHaveBeenCalled()
  })

  it('横スクロールした後でも移動先が正しい', () => {
    const { onItemDragComplete } = render()
    scroller().scrollLeft = 120
    expect(scroller().scrollLeft).toBe(120)
    drag(segs(rowOf('架空の日曜1日'))[0], offX('2026-12-20') - 120, slotX('2026-12-24', 'am') - 120)
    expect(onItemDragComplete).toHaveBeenCalledWith('sun1', { start_date: '2026-12-24', start_period: 'am', end_date: '2026-12-24', end_period: 'pm' })
  })

  it('AI 工程案が日曜にあっても、クリック・ドラッグできる', () => {
    const { onDraftClick, onDraftDragComplete } = render()
    const s = segs(rowOf('架空のAI案'))[0]
    act(() => { s.click() })
    expect(onDraftClick).toHaveBeenCalledWith(DRAFTS[0])
    drag(segs(rowOf('架空のAI案'))[0], offX('2026-12-27'), slotX('2026-12-28', 'am'))
    expect(onDraftDragComplete).toHaveBeenCalledWith('draft-sun', { start_date: '2026-12-28', start_period: 'am', end_date: '2026-12-28', end_period: 'pm' })
  })
})

describe('開始または終了が休業日の工程', () => {
  it('開始が休業日：左列に表示・左右のつまみが稼働日の端に出る', () => {
    render()
    const row = rowOf('架空の開始休み')
    expect(row.querySelector('td')!.textContent).toContain('開始が休業日')
    expect(row.querySelectorAll('div[title="開始をリサイズ"]')).toHaveLength(1)
    expect(row.querySelectorAll('div[title="終了をリサイズ"]')).toHaveLength(1)
  })

  it('開始が休業日：右へ 1 スロット移動 → 稼働スロット数（4）を保つ', () => {
    const { onItemDragComplete } = render()
    const s = segs(rowOf('架空の開始休み'))
    drag(s[1], slotX('2026-12-21', 'am'), slotX('2026-12-21', 'pm'))
    expect(onItemDragComplete).toHaveBeenCalledWith('startoff', { start_date: '2026-12-21', start_period: 'pm', end_date: '2026-12-23', end_period: 'am' })
  })

  it('開始が休業日：休業日の部分をつかんでも移動できる', () => {
    const { onItemDragComplete } = render()
    drag(segs(rowOf('架空の開始休み'))[0], offX('2026-12-20') + 4, slotX('2026-12-22', 'am'))
    expect(onItemDragComplete).toHaveBeenCalledTimes(1)
    const [, dates] = onItemDragComplete.mock.calls[0] as unknown as [string, { start_date: string }]
    expect(dates.start_date >= '2026-12-21').toBe(true)
  })

  it('開始が休業日：左のつまみで開始を早める（終了は変えない）', () => {
    const { onItemDragComplete } = render()
    const handle = rowOf('架空の開始休み').querySelector('div[title="開始をリサイズ"]')!
    drag(handle, slotX('2026-12-21', 'am'), slotX('2026-12-19', 'pm'))
    expect(onItemDragComplete).toHaveBeenCalledWith('startoff', { start_date: '2026-12-19', start_period: 'pm', end_date: '2026-12-22', end_period: 'pm' })
  })

  it('終了が休業日：右のつまみで終了を延ばす（開始は変えない）', () => {
    const { onItemDragComplete } = render()
    const row = rowOf('架空の終了休み')
    expect(row.querySelector('td')!.textContent).toContain('終了が休業日')
    const handle = row.querySelector('div[title="終了をリサイズ"]')!
    drag(handle, slotX('2026-12-19', 'pm'), slotX('2026-12-21', 'am'))
    expect(onItemDragComplete).toHaveBeenCalledWith('endoff', { start_date: '2026-12-18', start_period: 'am', end_date: '2026-12-21', end_period: 'am' })
  })

  it('休業日の部分は斜線・橙の枠で示す', () => {
    render()
    const off = segs(rowOf('架空の開始休み'))[0]
    expect(off.parentElement!.style.width).toBe('12px')
    expect(off.style.background).toContain('repeating-linear-gradient')
    expect(off.style.borderTop).toContain('rgb(217, 119, 6)')
  })
})

describe('通常の工程（従来どおり）', () => {
  it('移動・リサイズの結果は変わらない', () => {
    const { onItemDragComplete } = render()
    const row = rowOf('架空の通常工程')
    expect(row.querySelector('td')!.textContent).not.toContain('休業日')
    drag(segs(row)[0], slotX('2026-12-16', 'am'), slotX('2026-12-17', 'am'))
    expect(onItemDragComplete).toHaveBeenLastCalledWith('normal', { start_date: '2026-12-17', start_period: 'am', end_date: '2026-12-17', end_period: 'pm' })
  })

  it('右のつまみで日曜をまたいで延ばすと、日曜を飛ばす', () => {
    const { onItemDragComplete } = render()
    const handle = rowOf('架空の通常工程').querySelector('div[title="終了をリサイズ"]')!
    drag(handle, slotX('2026-12-16', 'pm'), slotX('2026-12-21', 'am'))
    expect(onItemDragComplete).toHaveBeenCalledWith('normal', { start_date: '2026-12-16', start_period: 'am', end_date: '2026-12-21', end_period: 'am' })
  })
})

// ── ドラッグ中の自動スクロール・範囲外へのドロップ ─────────────────────
/** タイムライン座標 x（スクロール込み）にある列 */
const colAt = (timelineX: number) => layout.find(c => timelineX >= c.xStart && timelineX < c.xEnd)!

describe('ドラッグ中にスクロールしても、離した位置の日付で保存する', () => {
  it('休業日だけの工程：マウスを止めたままスクロールしてから離す → スクロール後のポインターの下の日付', () => {
    const { onItemDragComplete } = render()
    const x = slotX('2026-12-22', 'am')
    fire(segs(rowOf('架空の日曜1日'))[0], 'pointerdown', offX('2026-12-20'))
    fire(window, 'pointermove', x)
    // 自動スクロール相当（pointermove なし）：ポインターの下が 12/29 AM になるだけスクロール
    const want = layout.find(c => c.type === 'slot' && c.date === '2026-12-29' && c.period === 'am')!
    const scroll = want.xStart + 5 - (x - LEFT_WIDTH)
    scroller().scrollLeft = scroll
    fire(window, 'pointerup', x)
    const target = colAt(x - LEFT_WIDTH + scroll)
    expect(target.type).toBe('slot')
    expect(onItemDragComplete).toHaveBeenCalledWith('sun1', { start_date: target.date, start_period: 'am', end_date: target.date, end_period: 'pm' })
    expect(target.date).not.toBe('2026-12-22')
  })

  it('通常の工程：マウスを止めたままスクロールしてから離す → スクロール後の位置で移動量を数える', () => {
    const { onItemDragComplete } = render()
    const x0 = slotX('2026-12-16', 'am')
    const x1 = slotX('2026-12-17', 'am')
    fire(segs(rowOf('架空の通常工程'))[0], 'pointerdown', x0)
    fire(window, 'pointermove', x1)
    scroller().scrollLeft = 124            // 12/18 AM〜12/19 PM（4 スロット）+ 日曜（12px）+ 12/21 AM… の分
    fire(window, 'pointerup', x1)
    const to = colAt(x1 - LEFT_WIDTH + 124)
    expect(to.type).toBe('slot')
    const startIdx = colAt(x0 - LEFT_WIDTH).workingSlotIndex!
    const delta = to.workingSlotIndex! - startIdx
    expect(delta).toBeGreaterThan(2)
    expect(onItemDragComplete).toHaveBeenCalledTimes(1)
    const [, dates] = onItemDragComplete.mock.calls[0] as unknown as [string, { start_date: string; start_period: string }]
    expect({ d: dates.start_date, p: dates.start_period }).toEqual({ d: to.date, p: (to as { period: string }).period })
  })

  it('自動スクロール（requestAnimationFrame）中のプレビューと保存する日付が一致する', async () => {
    const { onItemDragComplete } = render()
    const edgeX = VIEW_WIDTH - 10       // 右端の自動スクロール領域
    fire(segs(rowOf('架空の日曜1日'))[0], 'pointerdown', offX('2026-12-20'))
    fire(window, 'pointermove', edgeX)
    await act(async () => { await new Promise(r => setTimeout(r, 100)) })
    expect(scroller().scrollLeft).toBeGreaterThan(0)
    // ドラッグ中のツールチップ（プレビュー）の日付
    const tip = Array.from(container.querySelectorAll('div')).find(el => el.style.position === 'fixed' && el.textContent!.startsWith('移動:'))
    expect(tip).toBeTruthy()
    const preview = tip!.textContent!
    fire(window, 'pointerup', edgeX)
    expect(onItemDragComplete).toHaveBeenCalledTimes(1)
    const [, dates] = onItemDragComplete.mock.calls[0] as unknown as [string, { start_date: string; end_date: string }]
    const fmt = (s: string) => s.slice(5).replace('-', '/')
    expect(preview).toContain(`${fmt(dates.start_date)} AM 〜 ${fmt(dates.end_date)} PM`)
  })
})

describe('休業日だけの工程を、移動先にならない場所で離したら保存しない', () => {
  it('固定の左列の上（横スクロール中でも、その下に隠れた日付を移動先にしない）', () => {
    const { onItemDragComplete } = render()
    scroller().scrollLeft = 300
    fire(segs(rowOf('架空の日曜1日'))[0], 'pointerdown', offX('2026-12-20') - 300)
    fire(window, 'pointermove', 100)
    fire(window, 'pointerup', 100)
    // 左列の下には稼働日の列がある（誤認しやすい位置）
    expect(colAt(100 - LEFT_WIDTH + 300).type).toBe('slot')
    expect(onItemDragComplete).not.toHaveBeenCalled()
  })

  it('タイムラインの右の外', () => {
    const { onItemDragComplete } = render()
    drag(segs(rowOf('架空の日曜1日'))[0], offX('2026-12-20'), VIEW_WIDTH + 50)
    expect(onItemDragComplete).not.toHaveBeenCalled()
  })

  it('休業日の列の上で、自動スクロールで止まった場合も保存しない', () => {
    const { onItemDragComplete } = render()
    const x = slotX('2026-12-22', 'am')
    fire(segs(rowOf('架空の日曜1日'))[0], 'pointerdown', offX('2026-12-20'))
    fire(window, 'pointermove', x)
    // スクロール後、ポインターの下が日曜（12/27）の列になるようにする
    const sunday = layout.find(c => c.type === 'non-working' && c.date === '2026-12-27')!
    const scroll = sunday.xStart + 6 - (x - LEFT_WIDTH)
    scroller().scrollLeft = scroll
    expect(colAt(x - LEFT_WIDTH + scroll).type).toBe('non-working')
    fire(window, 'pointerup', x)
    expect(onItemDragComplete).not.toHaveBeenCalled()
  })
})

describe('計算できない移動は保存せず、案内を出す', () => {
  const range = (from: string, days: number) => Array.from({ length: days }, (_, i) => {
    const d = new Date(from + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + i); return d.toISOString().slice(0, 10)
  })

  it('28 日を超える連続休業をまたぐ配置', () => {
    // 12/23 から 40 日間休業。休業の中の 3 日工程を、直前の 12/22 へ置く → 残りは休業明けまで探す必要があり、上限で止まる
    const opts: ScheduleCalendarOptions = { nonWorkingWeekdays: [0], nonWorkingDates: range('2026-12-23', 40) }
    const item = mk('long', '架空の長期休業中', { start_date: '2027-01-05', end_date: '2027-01-07' })
    const { onItemDragComplete } = render({ items: [ITEMS[0], item], draftItems: [], calendarOptions: opts })
    const lay = buildColumnLayout(getTimelineColumns('2026-12-13', 60, opts))
    const c = lay.find(l => l.type === 'non-working' && l.date === '2027-01-05')!
    const t = lay.find(l => l.type === 'slot' && l.date === '2026-12-22' && l.period === 'am')!
    scroller().scrollLeft = 0
    drag(segs(rowOf('架空の長期休業中'))[0], LEFT_WIDTH + c.xStart + 6, LEFT_WIDTH + t.xStart + 5)
    expect(onItemDragComplete).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')!.textContent).toContain('移動しませんでした')
  })

  it('稼働日が存在しない設定', () => {
    const none: ScheduleCalendarOptions = { nonWorkingWeekdays: [0, 1, 2, 3, 4, 5, 6], nonWorkingDates: [] }
    const { onItemDragComplete } = render({ calendarOptions: none, draftItems: [] })
    const lay = buildColumnLayout(getTimelineColumns('2026-12-13', 60, none))
    expect(lay.every(c => c.type === 'non-working')).toBe(true)
    const c = lay.find(l => l.date === '2026-12-20')!
    drag(segs(rowOf('架空の日曜1日'))[0], LEFT_WIDTH + c.xStart + 6, LEFT_WIDTH + c.xStart + 200)
    expect(onItemDragComplete).not.toHaveBeenCalled()
  })

  it('計算上限を超える長期工程（開始が日曜）', () => {
    const item = mk('huge', '架空の超長期', { start_date: '2026-12-20', end_date: '2029-12-31' })
    const { onItemDragComplete } = render({ items: [ITEMS[0], item], draftItems: [] })
    const s = segs(rowOf('架空の超長期'))
    drag(s[1], slotX('2026-12-21', 'am'), slotX('2026-12-22', 'am'))
    expect(onItemDragComplete).not.toHaveBeenCalled()
    expect(container.querySelector('[role="alert"]')!.textContent).toContain('移動しませんでした')
  })
})
