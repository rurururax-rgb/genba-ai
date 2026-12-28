// @vitest-environment jsdom
/**
 * 工程表タイムラインの表示（業者名・工種の色・バー内のメモ・休業日・表示期間の端・AI 案・重複・遅延）と、
 * バーのクリック・ドラッグ移動・リサイズが従来どおり動くことを、画面を描画して確かめる。
 * DB・API には接続しない（データはすべて架空）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ScheduleTimeline } from '@/components/projects/ScheduleTimeline'
import type { ScheduleItem } from '@/lib/services/schedule'
import type { AIScheduleDraftItem } from '@/lib/ai/schedule/generate-schedule'
import { getCategoryPalette, DEFAULT_PALETTE, MEMO_MAX_CHARS } from '@/lib/services/schedule-timeline-style'
import { buildColumnLayout, getTimelineColumns, DEFAULT_CALENDAR } from '@/lib/services/schedule-slots'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const LEFT_WIDTH = 188  // ScheduleTimeline の左列の幅（座標計算の基準。変えていない）

const base: Omit<ScheduleItem, 'id' | 'name'> = {
  project_id: 'p1', company_id: 'c1', category: null, vendor_name: null, assignee: null,
  start_date: null, end_date: null, start_period: 'am', end_period: 'pm', status: 'planned',
  memo: null, sort_order: 0, source: 'manual', estimate_group_id: null, bar_color: null, created_at: '', updated_at: '',
}
const mk = (id: string, name: string, over: Partial<ScheduleItem>): ScheduleItem => ({ ...base, id, name, ...over })

const LONG_MEMO = '養生を先に行うこと。搬入は午前中のみ可。近隣への挨拶済み。駐車は現場前の1台分だけ使えます。'

// 今日 = 2026-12-14（月）。表示開始は最も早い工程の 3 日前 = 12/11（金）。日曜が休業日
const ITEMS: ScheduleItem[] = [
  mk('a', '架空の木工事', { category: '大工', vendor_name: '架空木工株式会社', memo: LONG_MEMO, start_date: '2026-12-14', end_date: '2026-12-17' }),
  mk('b', '架空の配線', { category: '電気', vendor_name: null, memo: null, start_date: '2026-12-15', end_date: '2026-12-15', end_period: 'am' }),
  mk('c', '架空の防水', { category: '防水', vendor_name: '架空防水', memo: '短いメモ', status: 'delayed', start_date: '2026-12-19', end_date: '2026-12-21' }),
  mk('d', '架空の片付け', { category: null, vendor_name: '', start_date: '2026-12-16', end_date: '2026-12-16' }),
  mk('e', '架空の長期工程', { category: '外構', vendor_name: 'とても長い名前の架空の外構工事業者株式会社東日本支店', start_date: '2026-12-14', end_date: '2027-01-31' }),
]
const DRAFTS: AIScheduleDraftItem[] = [{
  _draft_id: 'draft-1', name: '架空の塗装', category: '塗装', vendor_name: '架空塗装', duration_slots: 4, memo: null,
  estimate_group_id: null, start_date: '2026-12-22', end_date: '2026-12-23', start_period: 'am', end_period: 'pm',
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

function render(props: Partial<React.ComponentProps<typeof ScheduleTimeline>> = {}) {
  const onItemClick = vi.fn()
  const onDraftClick = vi.fn()
  const onItemDragComplete = vi.fn(async () => {})
  act(() => {
    root.render(
      <ScheduleTimeline
        items={ITEMS} conflictedIds={new Set()} onItemClick={onItemClick}
        draftItems={DRAFTS} onDraftClick={onDraftClick} onItemDragComplete={onItemDragComplete}
        {...props}
      />,
    )
  })
  return { onItemClick, onDraftClick, onItemDragComplete }
}

const rows = () => Array.from(container.querySelectorAll('tbody tr')) as HTMLTableRowElement[]
const rowOf = (name: string) => rows().find(r => r.querySelector('td')!.textContent!.includes(name))!
/** バーの各列の要素（title にツールチップを持つ） */
const barSegments = (row: HTMLElement) => Array.from(row.querySelectorAll('td > div[title]')) as HTMLDivElement[]
const rgb = (hex: string) => {
  const n = parseInt(hex.slice(1), 16)
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`
}

describe('左列：工程名と業者名', () => {
  it('業者名がある工程は業者名、空の工程は「業者未定」', () => {
    render()
    expect(rowOf('架空の木工事').querySelector('td')!.textContent).toContain('架空木工株式会社')
    expect(rowOf('架空の配線').querySelector('td')!.textContent).toContain('業者未定')
    expect(rowOf('架空の片付け').querySelector('td')!.textContent).toContain('業者未定')
  })

  it('長い業者名は 1 行で省略（折り返さない）・全文は title で確認できる', () => {
    render()
    const td = rowOf('架空の長期工程').querySelector('td')!
    const vendorEl = Array.from(td.querySelectorAll('div')).find(d => d.textContent === 'とても長い名前の架空の外構工事業者株式会社東日本支店')!
    expect(vendorEl.style.whiteSpace).toBe('nowrap')
    expect(vendorEl.style.textOverflow).toBe('ellipsis')
    expect(td.title).toContain('とても長い名前の架空の外構工事業者株式会社東日本支店')
  })

  it('状態ラベルは従来どおり（遅延・予定）、AI 案は「AI案」', () => {
    render()
    expect(rowOf('架空の防水').querySelector('td')!.textContent).toContain('遅延')
    expect(rowOf('架空の木工事').querySelector('td')!.textContent).toContain('予定')
    expect(rowOf('架空の塗装').querySelector('td')!.textContent).toContain('AI案')
  })
})

describe('バー：工種の色', () => {
  it('工種ごとの背景色・未分類と未知の工種は既定色', () => {
    render()
    expect(barSegments(rowOf('架空の木工事'))[0].style.background).toBe(rgb(getCategoryPalette('大工').bg))
    expect(barSegments(rowOf('架空の配線'))[0].style.background).toBe(rgb(getCategoryPalette('電気').bg))
    expect(barSegments(rowOf('架空の片付け'))[0].style.background).toBe(rgb(DEFAULT_PALETTE.bg))
    expect(barSegments(rowOf('架空の防水'))[0].style.background).toBe(rgb(DEFAULT_PALETTE.bg))
    expect(getCategoryPalette('大工').bg).not.toBe(getCategoryPalette('電気').bg)
  })

  it('継承プロパティ名の工種（constructor など）でも描画エラーにならず既定色・凡例は「未分類・その他」', () => {
    const names = ['constructor', '__proto__', 'toString', 'hasOwnProperty']
    const odd = names.map((c, i) => mk(`x${i}`, `架空の工程${i}`, { category: c, start_date: '2026-12-15', end_date: '2026-12-16' }))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    render({ items: odd, draftItems: [{ ...DRAFTS[0], category: '__proto__' }] })
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
    for (let i = 0; i < names.length; i++) {
      const row = rowOf(`架空の工程${i}`)
      expect(barSegments(row)[0].style.background).toBe(rgb(DEFAULT_PALETTE.bg))
      expect(row.querySelector('td')!.textContent).toContain(names[i])
    }
    expect(barSegments(rowOf('架空の塗装'))[0].style.background).toMatch(/^rgba\(238, 242, 247/)
    const legend = container.querySelector('[aria-label="工種の色分け"]')!
    expect(legend.textContent).toContain('未分類・その他')
    for (const n of names) expect(legend.textContent).not.toContain(n)
  })

  it('凡例に表示中の工種と未分類が出る', () => {
    render()
    const legend = container.querySelector('[aria-label="工種の色分け"]')!
    for (const t of ['大工', '電気', '外構', '塗装', '未分類・その他', '点線＝AI工程案', '赤枠＝遅延']) expect(legend.textContent).toContain(t)
    expect(legend.textContent).not.toContain('左官')
  })

  it('遅延は赤い枠と「遅延」の印', () => {
    render()
    const seg = barSegments(rowOf('架空の防水'))[0]
    expect(seg.style.borderTop).toContain('2px solid')
    expect(seg.style.borderTop).toContain('rgb(220, 38, 38)')
    expect(seg.textContent).toContain('遅延')
  })

  it('AI 工程案は点線の枠・✨ 付き', () => {
    render()
    const seg = barSegments(rowOf('架空の塗装'))[0]
    expect(seg.style.borderTop).toContain('dashed')
    expect(seg.textContent).toContain('✨')
  })

  it('同じ業者の重複は左列とバーに ⚠', () => {
    render({ conflictedIds: new Set(['a']) })
    const row = rowOf('架空の木工事')
    expect(row.querySelector('td')!.textContent).toContain('⚠')
    expect(barSegments(row)[0].textContent).toContain('⚠')
    expect(barSegments(row)[0].title).toContain('日程が重なっています')
  })
})

describe('バー：業者名・メモ', () => {
  it('複数日のバーは業者名と短いメモ、全文はツールチップ', () => {
    render()
    const seg = barSegments(rowOf('架空の木工事'))[0]
    expect(seg.textContent).toContain('架空木工株式会社')
    expect(seg.textContent).toContain(LONG_MEMO.slice(0, MEMO_MAX_CHARS) + '…')
    expect(seg.textContent).not.toContain(LONG_MEMO)
    expect(seg.title).toContain(`メモ: ${LONG_MEMO}`)
  })

  it('半日のバーは業者名・メモを出さない（隣にはみ出さない）', () => {
    render()
    const segs = barSegments(rowOf('架空の配線'))
    expect(segs).toHaveLength(1)
    const label = segs[0].querySelector('div[style*="pointer-events: none"]') as HTMLDivElement
    expect(label.style.overflow).toBe('hidden')
    // ラベルの幅はバー（30px）より狭い
    expect(parseFloat(label.style.width)).toBeLessThan(30)
    expect(segs[0].textContent).not.toContain('業者未定')
  })

  it('業者名もメモも無いバーは 2 行目を作らない', () => {
    render()
    const label = barSegments(rowOf('架空の片付け'))[0].querySelector('div[style*="pointer-events: none"]') as HTMLDivElement
    expect(label.children).toHaveLength(1)
  })
})

describe('休業日・表示期間の端', () => {
  it('日曜（休業日）をまたぐバーは休業日の列でも正しい色（不正な色文字列にならない）', () => {
    render()
    const segs = barSegments(rowOf('架空の防水'))
    // 土曜 2 列 + 日曜（休業）1 列 + 月曜 2 列
    expect(segs).toHaveLength(5)
    const off = segs[2]
    expect(off.style.background).toMatch(/^rgba\(/)
    expect(off.parentElement!.style.width).toBe('12px')
  })

  it('右端で切れるバーは ▶、次週に送ると左端で切れるバーに ◀ と工程名', () => {
    // 表示の上限（約 6 か月）を超える工程は右端で切れる。この工程があると表示が長くなる（描画が重い）ので、このテストだけで使う
    render({ items: ITEMS.map(i => (i.id === 'e' ? { ...i, end_date: '2028-06-30' } : i)) })
    expect(rowOf('架空の長期工程').textContent).toContain('▶')
    const next = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '次週 →')!
    act(() => { next.click() })
    // 12/14 から始まる長期工程は、表示開始（12/18）より前から続いている
    const segs = barSegments(rowOf('架空の長期工程'))
    expect(segs.length).toBeGreaterThan(0)
    expect(segs[0].textContent).toContain('◀')
    expect(segs[0].textContent).toContain('架空の長期工程')
    // 左端で切れている側には開始のつまみを出さない
    expect(segs[0].querySelector('div[title="開始をリサイズ"]')).toBeNull()
  })
})

describe('操作（従来どおり）', () => {
  it('バーと左列のクリックで編集を開く・AI 案は onDraftClick', () => {
    const { onItemClick, onDraftClick } = render()
    act(() => { barSegments(rowOf('架空の木工事'))[1].click() })
    expect(onItemClick).toHaveBeenCalledWith(ITEMS[0])
    act(() => { rowOf('架空の配線').querySelector('td')!.click() })
    expect(onItemClick).toHaveBeenCalledWith(ITEMS[1])
    act(() => { barSegments(rowOf('架空の塗装'))[0].click() })
    expect(onDraftClick).toHaveBeenCalledWith(DRAFTS[0])
  })

  const layout = buildColumnLayout(getTimelineColumns('2026-12-11', 60, DEFAULT_CALENDAR))
  const xOf = (date: string, period: 'am' | 'pm') => {
    const c = layout.find(l => l.type === 'slot' && l.date === date && l.period === period)!
    return LEFT_WIDTH + c.xStart + 5
  }
  const fire = (target: EventTarget, type: string, clientX: number) =>
    act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX, clientY: 10 })) })

  it('ドラッグで移動（1 日後へ）', () => {
    const { onItemDragComplete } = render()
    const seg = barSegments(rowOf('架空の片付け'))[0]
    fire(seg, 'pointerdown', xOf('2026-12-16', 'am'))
    fire(window, 'pointermove', xOf('2026-12-17', 'am'))
    fire(window, 'pointerup', xOf('2026-12-17', 'am'))
    expect(onItemDragComplete).toHaveBeenCalledWith('d', { start_date: '2026-12-17', start_period: 'am', end_date: '2026-12-17', end_period: 'pm' })
  })

  it('右端のつまみで終了を延ばす', () => {
    const { onItemDragComplete } = render()
    const segs = barSegments(rowOf('架空の片付け'))
    const right = segs[segs.length - 1].querySelector('div[title="終了をリサイズ"]')!
    fire(right, 'pointerdown', xOf('2026-12-16', 'pm'))
    fire(window, 'pointermove', xOf('2026-12-17', 'pm'))
    fire(window, 'pointerup', xOf('2026-12-17', 'pm'))
    expect(onItemDragComplete).toHaveBeenLastCalledWith('d', { start_date: '2026-12-16', start_period: 'am', end_date: '2026-12-17', end_period: 'pm' })
  })

  it('左端のつまみで開始を早める', () => {
    const { onItemDragComplete } = render()
    const segs = barSegments(rowOf('架空の片付け'))
    const left = segs[0].querySelector('div[title="開始をリサイズ"]')!
    fire(left, 'pointerdown', xOf('2026-12-16', 'am'))
    fire(window, 'pointermove', xOf('2026-12-15', 'pm'))
    fire(window, 'pointerup', xOf('2026-12-15', 'pm'))
    expect(onItemDragComplete).toHaveBeenLastCalledWith('d', { start_date: '2026-12-15', start_period: 'pm', end_date: '2026-12-16', end_period: 'pm' })
  })

  it('休業日（日曜）をまたいで移動すると日曜を飛ばす', () => {
    const { onItemDragComplete } = render()
    const seg = barSegments(rowOf('架空の片付け'))[0]
    // 12/16 AM → 12/21（月）AM へ。間の日曜は数えない
    fire(seg, 'pointerdown', xOf('2026-12-16', 'am'))
    fire(window, 'pointermove', xOf('2026-12-21', 'am'))
    fire(window, 'pointerup', xOf('2026-12-21', 'am'))
    expect(onItemDragComplete).toHaveBeenCalledWith('d', { start_date: '2026-12-21', start_period: 'am', end_date: '2026-12-21', end_period: 'pm' })
  })
})
