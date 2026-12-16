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
  memo: null, sort_order: 0, source: 'manual', estimate_group_id: null, created_at: '', updated_at: '',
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

function render() {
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
      />,
    )
  })
  return { onItemClick, onDraftClick, onItemDragComplete, onDraftDragComplete }
}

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
    const scroller = container.querySelector('table')!.parentElement as HTMLDivElement
    scroller.scrollLeft = 120
    expect(scroller.scrollLeft).toBe(120)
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
