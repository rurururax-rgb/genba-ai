// @vitest-environment jsdom
/**
 * 工程表の表示期間：登録済みの工程・AI 工程案の最後の日＋予備日数まで表示し、右端へのスクロールで伸ばす（上限あり）。
 * DB・API には接続しない（データはすべて架空）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ScheduleTimeline } from '@/components/projects/ScheduleTimeline'
import type { ScheduleItem } from '@/lib/services/schedule'
import type { AIScheduleDraftItem } from '@/lib/ai/schedule/generate-schedule'
import {
  getRequiredTimelineDays, getTimelineDays, addDays, dayDiff,
  TIMELINE_TAIL_DAYS, TIMELINE_MAX_DAYS,
} from '@/lib/services/schedule-slots'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('getRequiredTimelineDays / getTimelineDays', () => {
  it('最後の終了日＋予備日数（終了日が無ければ開始日）', () => {
    const v = '2026-12-14'
    expect(getRequiredTimelineDays(v, [{ start_date: '2026-12-17', end_date: '2027-02-28' }])).toBe(dayDiff('2027-02-28', v) + 1 + TIMELINE_TAIL_DAYS)
    expect(getRequiredTimelineDays(v, [{ start_date: '2027-01-05', end_date: null }])).toBe(dayDiff('2027-01-05', v) + 1 + TIMELINE_TAIL_DAYS)
    expect(getRequiredTimelineDays(v, [{ start_date: '2026-12-20', end_date: '2026-12-21' }, { start_date: '2026-12-15', end_date: '2027-03-31' }]))
      .toBe(dayDiff('2027-03-31', v) + 1 + TIMELINE_TAIL_DAYS)
  })
  it('日付のある工程が無い・表示開始より前に終わる工程だけなら 0', () => {
    expect(getRequiredTimelineDays('2026-12-14', [])).toBe(0)
    expect(getRequiredTimelineDays('2026-12-14', [{ start_date: null, end_date: null }])).toBe(0)
    expect(getRequiredTimelineDays('2026-12-14', [{ start_date: '2026-11-01', end_date: '2026-11-30' }])).toBe(0)
  })
  it('表示日数は現在の日数と必要な日数の大きい方、上限あり', () => {
    expect(getTimelineDays(60, 30)).toBe(60)
    expect(getTimelineDays(60, 91)).toBe(91)
    expect(getTimelineDays(60, 5000)).toBe(TIMELINE_MAX_DAYS)
    expect(getTimelineDays(9999, 0)).toBe(TIMELINE_MAX_DAYS)
  })
})

// ── 画面 ──────────────────────────────────────────────────────

const base: Omit<ScheduleItem, 'id' | 'name'> = {
  project_id: 'p1', company_id: 'c1', category: '大工', vendor_name: '架空工務店', assignee: null,
  start_date: null, end_date: null, start_period: 'am', end_period: 'pm', status: 'planned',
  memo: null, sort_order: 0, source: 'manual', estimate_group_id: null, bar_color: null, created_at: '', updated_at: '',
}
const mk = (id: string, name: string, over: Partial<ScheduleItem>): ScheduleItem => ({ ...base, id, name, ...over })
const draft = (start: string, end: string): AIScheduleDraftItem => ({
  _draft_id: 'd1', name: '架空のAI案', category: '塗装', vendor_name: null, duration_slots: 2, memo: null,
  estimate_group_id: null, start_date: start, end_date: end, start_period: 'am', end_period: 'pm',
})

class RO { observe() {} disconnect() {} unobserve() {} }
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-14T03:00:00Z'))   // 今日 = 12/14（月）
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

type Props = React.ComponentProps<typeof ScheduleTimeline>
function render(props: Partial<Props>) {
  act(() => {
    root.render(<ScheduleTimeline items={[]} conflictedIds={new Set()} onItemClick={() => {}} {...props} />)
  })
}
const scroller = () => container.querySelector('table')!.parentElement as HTMLDivElement
/** 日付ヘッダー（休業日も 1 日 1 つ）の日付 */
const headerDates = () => {
  const ths = Array.from(container.querySelectorAll('thead tr:first-child th')).slice(1)
  return ths.length
}
/** 表示期間（ナビゲーションの「MM/DD 〜 MM/DD」） */
const rangeLabel = () => Array.from(container.querySelectorAll('span')).find(s => /^(\d{4}\/)?\d\d\/\d\d 〜 (\d{4}\/)?\d\d\/\d\d$/.test(s.textContent ?? ''))!.textContent!
/** 表示期間の見出しの期待値（年をまたぐときは年つき） */
const label = (start: string, end: string) => start.slice(0, 4) === end.slice(0, 4)
  ? `${start.slice(5).replace('-', '/')} 〜 ${end.slice(5).replace('-', '/')}`
  : `${start.replaceAll('-', '/')} 〜 ${end.replaceAll('-', '/')}`

describe('表示期間', () => {
  it('60 日以内の工期：従来どおり 60 日', () => {
    render({ items: [mk('a', '架空の工程', { start_date: '2026-12-17', end_date: '2027-01-10' })] })
    expect(headerDates()).toBe(60)
    expect(rangeLabel()).toBe(label('2026-12-14', addDays('2026-12-14', 59)))
  })

  it('60 日を超え、年をまたぐ工期（12/17〜2/28）：2/28 ＋ 14 日まで横スクロールで見られる', () => {
    render({ items: [
      mk('a', '架空の着工', { start_date: '2026-12-17', end_date: '2026-12-25' }),
      mk('b', '架空の仕上げ', { start_date: '2027-02-20', end_date: '2027-02-28' }),
    ] })
    // 表示開始は最も早い工程の 3 日前 = 12/14
    expect(rangeLabel()).toBe('2026/12/14 〜 2027/03/14')
    expect(headerDates()).toBe(dayDiff('2027-03-14', '2026-12-14') + 1)
    // 最後の工程のバーが描かれている
    const row = Array.from(container.querySelectorAll('tbody tr')).find(r => r.textContent!.includes('架空の仕上げ'))!
    expect(row.querySelectorAll('td > div[title]').length).toBeGreaterThan(0)
  })

  it('工程の追加・終了日の延長で表示期間が伸び、スクロール位置は変わらない', () => {
    const a = mk('a', '架空の工程', { start_date: '2026-12-17', end_date: '2027-01-10' })
    render({ items: [a] })
    expect(headerDates()).toBe(60)
    scroller().scrollLeft = 480
    // 終了日を延長（編集・ドラッグ後の保存と同じく props が変わる）
    render({ items: [{ ...a, end_date: '2027-03-20' }] })
    expect(rangeLabel()).toBe(label('2026-12-14', addDays('2027-03-20', TIMELINE_TAIL_DAYS)))
    expect(scroller().scrollLeft).toBe(480)
    // 工程の追加
    render({ items: [{ ...a, end_date: '2027-03-20' }, mk('b', '架空の追加工程', { start_date: '2027-04-01', end_date: '2027-04-10' })] })
    expect(rangeLabel()).toBe(label('2026-12-14', addDays('2027-04-10', TIMELINE_TAIL_DAYS)))
    expect(scroller().scrollLeft).toBe(480)
  })

  it('AI 工程案の最後の終了日まで表示する', () => {
    render({ items: [mk('a', '架空の工程', { start_date: '2026-12-17', end_date: '2026-12-20' })], draftItems: [draft('2027-03-01', '2027-03-05')] })
    expect(rangeLabel()).toBe(label('2026-12-14', addDays('2027-03-05', TIMELINE_TAIL_DAYS)))
  })

  it('通常の横スクロールで右端に近づくと 30 日伸び、スクロール位置は変わらない', () => {
    render({ items: [mk('a', '架空の工程', { start_date: '2026-12-17', end_date: '2027-01-10' })] })
    const sc = scroller()
    Object.defineProperty(sc, 'clientWidth', { configurable: true, get: () => 1000 })
    Object.defineProperty(sc, 'scrollWidth', { configurable: true, get: () => 3000 })
    sc.scrollLeft = 1000                                    // 右端まで 1000px → 伸ばさない
    act(() => { sc.dispatchEvent(new Event('scroll')) })
    expect(headerDates()).toBe(60)
    sc.scrollLeft = 1800                                    // 右端まで 200px → 伸ばす
    act(() => { sc.dispatchEvent(new Event('scroll')) })
    expect(headerDates()).toBe(90)
    expect(sc.scrollLeft).toBe(1800)
  })

  it('スクロールで伸ばし続けても上限で止まり、上限を超える工期には案内を出す', () => {
    render({ items: [mk('a', '架空の超長期', { start_date: '2026-12-17', end_date: '2029-06-30' })] })
    expect(headerDates()).toBe(TIMELINE_MAX_DAYS)
    // 年をまたぐ長い表示期間では見出しに年を出す
    expect(rangeLabel()).toBe(label('2026-12-14', addDays('2026-12-14', TIMELINE_MAX_DAYS - 1)))
    expect(container.textContent).toContain(`表示は最大 ${TIMELINE_MAX_DAYS} 日です。2029/06/30 までの続きは「次週 →」で表示できます`)
    const sc = scroller()
    Object.defineProperty(sc, 'clientWidth', { configurable: true, get: () => 1000 })
    Object.defineProperty(sc, 'scrollWidth', { configurable: true, get: () => 1100 })
    for (let i = 0; i < 5; i++) act(() => { sc.dispatchEvent(new Event('scroll')) })
    expect(headerDates()).toBe(TIMELINE_MAX_DAYS)
  })

  it('上限に収まる工期では案内を出さない', () => {
    render({ items: [mk('a', '架空の工程', { start_date: '2026-12-17', end_date: '2027-02-28' })] })
    expect(container.textContent).not.toContain('表示は最大')
  })

  it('長期案件の描画負荷：工期が上限を超えても、描くのは上限日数分の列だけ', () => {
    // CI で並列に動く他のテストの負荷にならないよう行数は少なめ（実際の描画時間はブラウザで確認）
    const items = Array.from({ length: 2 }, (_, i) => mk(`i${i}`, `架空の工程${i}`, {
      start_date: addDays('2026-12-17', i * 10), end_date: addDays('2026-12-17', i * 10 + 400),
    }))
    const t0 = performance.now()
    render({ items })
    const ms = performance.now() - t0
    expect(headerDates()).toBe(TIMELINE_MAX_DAYS)
    const cols = container.querySelectorAll('colgroup col').length - 1
    const cells = container.querySelectorAll('tbody td').length
    expect(cells).toBe(2 * (cols + 1))
    expect(cols).toBeLessThanOrEqual(TIMELINE_MAX_DAYS * 2)
    // 参考値（環境で変わるので緩い上限）。上限が無いと 400 日超 × 30 行を描くことになる
    expect(ms).toBeLessThan(15000)
  })
})

describe('行の描き直しを減らしても、編集を開くと最新の工程が渡る', () => {
  it('バーに出ない項目（担当者）だけを変えても、クリックで最新の工程を渡す', () => {
    const onItemClick = vi.fn()
    const a = mk('a', '架空の工程', { start_date: '2026-12-17', end_date: '2026-12-18', assignee: '架空の担当A' })
    render({ items: [a], onItemClick })
    const updated = { ...a, assignee: '架空の担当B' }
    render({ items: [updated], onItemClick })
    const seg = container.querySelector('tbody td > div[title]') as HTMLDivElement
    act(() => { seg.click() })
    expect(onItemClick).toHaveBeenLastCalledWith(updated)
  })
})

describe('一度広げた表示期間は縮めない（スクロール位置を戻さない）', () => {
  const short = mk('a', '架空の着工', { start_date: '2026-12-17', end_date: '2026-12-25' })
  const last  = mk('z', '架空の仕上げ', { start_date: '2027-02-20', end_date: '2027-02-28' })
  const extended = dayDiff(addDays('2027-02-28', TIMELINE_TAIL_DAYS), '2026-12-14') + 1   // 12/14〜3/14

  function expectKept(after: Partial<Props>) {
    render({ items: [short, last] })
    expect(headerDates()).toBe(extended)
    scroller().scrollLeft = 2400
    render(after)
    expect(headerDates()).toBe(extended)
    expect(rangeLabel()).toBe('2026/12/14 〜 2027/03/14')
    expect(scroller().scrollLeft).toBe(2400)
  }

  it('最後の工程の終了日を短くする', () => {
    expectKept({ items: [short, { ...last, end_date: '2027-01-08' }] })
  })

  it('最後の工程を削除する', () => {
    expectKept({ items: [short] })
  })

  it('長い AI 工程案を破棄する', () => {
    render({ items: [short], draftItems: [draft('2027-02-01', '2027-02-28')] })
    expect(headerDates()).toBe(extended)
    scroller().scrollLeft = 2400
    render({ items: [short], draftItems: [] })
    expect(headerDates()).toBe(extended)
    expect(scroller().scrollLeft).toBe(2400)
  })

  it('ドラッグで延ばした工期の保存に失敗し、元の日程に戻る', () => {
    // ScheduleTab は保存前に新しい日程を反映し（楽観的更新）、失敗すると元の工程に戻す
    render({ items: [short, last] })
    scroller().scrollLeft = 2400
    render({ items: [short, { ...last, end_date: '2027-03-31' }] })
    const grown = dayDiff(addDays('2027-03-31', TIMELINE_TAIL_DAYS), '2026-12-14') + 1
    expect(headerDates()).toBe(grown)
    render({ items: [short, last] })
    expect(headerDates()).toBe(grown)
    expect(scroller().scrollLeft).toBe(2400)
  })

  it('保った日数も上限は超えない', () => {
    render({ items: [mk('h', '架空の超長期', { start_date: '2026-12-17', end_date: '2029-06-30' })] })
    expect(headerDates()).toBe(TIMELINE_MAX_DAYS)
    render({ items: [short] })
    expect(headerDates()).toBe(TIMELINE_MAX_DAYS)
  })

  it('「次週」「前週」「今日」の移動は従来どおり（表示開始日が動き、日数は保つ）', () => {
    render({ items: [short, last] })
    const btn = (t: string) => Array.from(container.querySelectorAll('button')).find(b => b.textContent === t)!
    act(() => { btn('次週 →').click() })
    expect(rangeLabel().startsWith('2026/12/21 〜')).toBe(true)
    expect(headerDates()).toBe(extended)
    act(() => { btn('← 前週').click() })
    act(() => { btn('← 前週').click() })
    expect(rangeLabel().startsWith('2026/12/07 〜')).toBe(true)
    // 表示開始が早まった分、最後の工程＋予備日数まで届くように伸びる
    expect(headerDates()).toBe(dayDiff(addDays('2027-02-28', TIMELINE_TAIL_DAYS), '2026-12-07') + 1)
    act(() => { btn('今日').click() })
    expect(rangeLabel().startsWith('2026/12/11 〜')).toBe(true)
  })
})
