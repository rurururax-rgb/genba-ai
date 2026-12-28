// @vitest-environment jsdom
/**
 * 工程バーの色：工程表の表示（指定色・警告表示の優先）と、工程の追加・編集モーダルでの選択・保存。
 * 本物の ScheduleTab を描画し、API は fetch の模擬で応える（DB・本番には接続しない。データはすべて架空）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ScheduleTab } from '@/components/projects/ScheduleTab'
import { ScheduleTimeline } from '@/components/projects/ScheduleTimeline'
import type { ScheduleItem } from '@/lib/services/schedule'
import { getCategoryPalette, paletteFromColor, BAR_COLOR_PRESETS } from '@/lib/services/schedule-timeline-style'
import { buildColumnLayout, getTimelineColumns, DEFAULT_CALENDAR } from '@/lib/services/schedule-slots'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const base: Omit<ScheduleItem, 'id' | 'name'> = {
  project_id: 'p1', company_id: 'c1', category: '大工', vendor_name: '架空工務店', assignee: null,
  start_date: null, end_date: null, start_period: 'am', end_period: 'pm', status: 'planned',
  memo: null, sort_order: 0, source: 'manual', estimate_group_id: null, bar_color: null, created_at: '', updated_at: '',
}
const mk = (id: string, name: string, over: Partial<ScheduleItem>): ScheduleItem => ({ ...base, id, name, ...over })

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
  vi.unstubAllGlobals()
})

const rgb = (hex: string) => { const n = parseInt(hex.slice(1), 16); return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})` }
const rowOf = (name: string) => Array.from(container.querySelectorAll('tbody tr')).find(r => r.querySelector('td')!.textContent!.includes(name)) as HTMLTableRowElement
const segs = (row: HTMLElement) => Array.from(row.querySelectorAll('td > div[title]')) as HTMLDivElement[]
/** 左列の色見本（工種の色の帯） */
const stripeOf = (row: HTMLElement) => row.querySelector('td span[aria-hidden]') as HTMLSpanElement

// ── 工程表の表示 ─────────────────────────────────────────────

describe('工程表：指定色の表示', () => {
  const ITEMS = [
    mk('auto', '架空の自動配色', { start_date: '2026-12-15', end_date: '2026-12-16' }),
    mk('blue', '架空の青', { bar_color: '#3B82F6', start_date: '2026-12-15', end_date: '2026-12-16' }),
    mk('late', '架空の遅延', { bar_color: '#3B82F6', status: 'delayed', start_date: '2026-12-17', end_date: '2026-12-18' }),
    mk('sun', '架空の休業日開始', { bar_color: '#8B74F0', start_date: '2026-12-20', end_date: '2026-12-22' }),
    mk('dup1', '架空の重複1', { bar_color: '#DB5FA6', vendor_name: '架空重複業者', start_date: '2026-12-23', end_date: '2026-12-24' }),
  ]
  const render = (items = ITEMS, conflicted = new Set(['dup1'])) => {
    const onItemDragComplete = vi.fn(async () => {})
    act(() => { root.render(<ScheduleTimeline items={items} conflictedIds={conflicted} onItemClick={() => {}} onItemDragComplete={onItemDragComplete} />) })
    return { onItemDragComplete }
  }

  it('色を指定していない工程は工種の色のまま。指定した工程はバーと左の色見本が指定色', () => {
    render()
    expect(segs(rowOf('架空の自動配色'))[0].style.background).toBe(rgb(getCategoryPalette('大工').bg))
    const p = paletteFromColor('#3B82F6')
    expect(segs(rowOf('架空の青'))[0].style.background).toBe(rgb(p.bg))
    expect(stripeOf(rowOf('架空の青')).style.background).toBe(rgb(p.accent))
    expect(stripeOf(rowOf('架空の自動配色')).style.background).toBe(rgb(getCategoryPalette('大工').accent))
  })

  it('遅延の赤枠・休業日の斜線と橙・重複の ⚠ は指定色より優先して残る', () => {
    render()
    const late = segs(rowOf('架空の遅延'))[0]
    expect(late.style.background).toBe(rgb(paletteFromColor('#3B82F6').bg))
    expect(late.style.borderTop).toContain('rgb(220, 38, 38)')
    expect(late.textContent).toContain('遅延')
    const off = segs(rowOf('架空の休業日開始'))[0]
    expect(off.style.background).toContain('repeating-linear-gradient')
    expect(off.style.borderTop).toContain('rgb(217, 119, 6)')
    expect(rowOf('架空の休業日開始').querySelector('td')!.textContent).toContain('開始が休業日')
    expect(rowOf('架空の重複1').querySelector('td')!.textContent).toContain('⚠')
  })

  it('凡例：色を指定した工程の工種は凡例に数えず、指定色の説明を出す', () => {
    render([ITEMS[0], mk('x', '架空の電気（青）', { category: '電気', bar_color: '#3B82F6', start_date: '2026-12-15', end_date: '2026-12-15' })], new Set())
    const legend = container.querySelector('[aria-label="工種の色分け"]')!
    expect(legend.textContent).toContain('大工')
    expect(legend.textContent).not.toContain('電気')
    expect(legend.textContent).toContain('色を指定した工程は指定の色で表示')
  })

  it('色だけを変えた工程も描き直される（行の描き直しを減らす仕組みのもとで）', () => {
    const a = mk('a', '架空の工程', { start_date: '2026-12-15', end_date: '2026-12-16' })
    render([a], new Set())
    expect(segs(rowOf('架空の工程'))[0].style.background).toBe(rgb(getCategoryPalette('大工').bg))
    render([{ ...a, bar_color: '#1FA393' }], new Set())
    expect(segs(rowOf('架空の工程'))[0].style.background).toBe(rgb(paletteFromColor('#1FA393').bg))
    render([{ ...a, bar_color: null }], new Set())
    expect(segs(rowOf('架空の工程'))[0].style.background).toBe(rgb(getCategoryPalette('大工').bg))
  })

  it('指定色の工程もドラッグ移動・右端のリサイズは従来どおり', () => {
    const { onItemDragComplete } = render()
    const layout = buildColumnLayout(getTimelineColumns('2026-12-12', 60, DEFAULT_CALENDAR))
    const x = (date: string, period: 'am' | 'pm') => 188 + layout.find(c => c.type === 'slot' && c.date === date && c.period === period)!.xStart + 5
    const fire = (t: EventTarget, type: string, cx: number) => act(() => { t.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: cx, clientY: 10 })) })
    const seg = segs(rowOf('架空の青'))[0]
    fire(seg, 'pointerdown', x('2026-12-15', 'am')); fire(window, 'pointermove', x('2026-12-16', 'am')); fire(window, 'pointerup', x('2026-12-16', 'am'))
    expect(onItemDragComplete).toHaveBeenLastCalledWith('blue', { start_date: '2026-12-16', start_period: 'am', end_date: '2026-12-17', end_period: 'pm' })
  })
})

// ── 追加・編集モーダル（本物の ScheduleTab） ─────────────────────

type Call = { method: string; url: string; body?: Record<string, unknown> }

function setupApi(initial: ScheduleItem[], opts: { patchStatus?: number; patchError?: string } = {}) {
  let items = initial.map(i => ({ ...i }))
  const calls: Call[] = []
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
    calls.push({ method, url: url.pathname, body })
    if (method === 'GET' && url.pathname === '/api/schedule-items') return reply(items)
    if (method === 'GET' && url.pathname === '/api/estimate-groups') return reply([])
    if (method === 'GET' && url.pathname.endsWith('/schedule-settings')) return reply({ nonWorkingWeekdays: [0], nonWorkingDates: [] })
    if (method === 'POST' && url.pathname === '/api/schedule-items') {
      const created = mk(`new${items.length}`, String(body!.name), { ...(body as Partial<ScheduleItem>), bar_color: (body!.bar_color as string | undefined)?.toUpperCase() ?? null })
      items = [...items, created]
      return reply(created, 201)
    }
    const m = /^\/api\/schedule-items\/([^/]+)$/.exec(url.pathname)
    if (m && method === 'PATCH') {
      if (opts.patchStatus) return reply({ error: opts.patchError ?? '保存できませんでした。もう一度お試しください。' }, opts.patchStatus)
      items = items.map(i => (i.id !== m[1] ? i : { ...i, ...body, ...('bar_color' in body! ? { bar_color: (body!.bar_color as string | null)?.toUpperCase() ?? null } : {}) } as ScheduleItem))
      return reply(items.find(i => i.id === m[1]))
    }
    if (method === 'POST' && url.pathname === '/api/schedule-items/ai-draft') {
      return reply({ items: [{ name: '架空のAI案', category: '塗装', vendor_name: null, duration_slots: 2, memo: null, estimate_group_id: null, start_date: '2026-12-21', end_date: '2026-12-21', start_period: 'am', end_period: 'pm' }] })
    }
    return reply({ error: 'unexpected' }, 403)
  })
  vi.stubGlobal('fetch', fetchMock)
  return { calls, patches: () => calls.filter(c => c.method === 'PATCH'), posts: () => calls.filter(c => c.method === 'POST'), gets: () => calls.filter(c => c.method === 'GET' && c.url === '/api/schedule-items').length }
}

const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) }) }
const button = (text: string) => Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim() === text) as HTMLButtonElement
const click = (el: Element) => act(() => { (el as HTMLElement).click() })
const modal = () => container.querySelector('form') as HTMLFormElement | null
const preview = () => container.querySelector('[data-testid="bar-color-preview"]') as HTMLDivElement
function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
  act(() => { el.dispatchEvent(new Event('input', { bubbles: true })) })
}
const submit = async () => { await act(async () => { modal()!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await flush() }
async function mount() {
  act(() => { root.render(<ScheduleTab projectId="p1" />) })
  await flush()
}
async function openEdit(name: string) {
  click(rowOf(name).querySelector('td')!)
  await flush()
  expect(modal()).not.toBeNull()
}

describe('モーダル：バーの色を選んで保存', () => {
  const ITEM = mk('i1', '架空の木工事', { start_date: '2026-12-15', end_date: '2026-12-16', memo: '元のメモ' })

  it('既存工程の色を変更・保存 → PATCH に bar_color・読み込み直した工程表は指定色', async () => {
    const api = setupApi([ITEM])
    await mount()
    expect(segs(rowOf('架空の木工事'))[0].style.background).toBe(rgb(getCategoryPalette('大工').bg))
    await openEdit('架空の木工事')
    // 初期値は自動（工種の色）
    expect(button('自動（工種の色）').getAttribute('aria-pressed')).toBe('true')
    expect(preview().textContent).toContain('自動（大工の色）')
    const blue = BAR_COLOR_PRESETS.find(p => p.label === '設備')!
    click(container.querySelector(`button[aria-label="設備の色"]`)!)
    // プレビューは指定色の配色
    expect(preview().style.background).toBe(rgb(paletteFromColor(blue.color).bg))
    expect(preview().textContent).toContain(`指定の色 ${blue.color}`)
    await submit()
    expect(api.patches()).toHaveLength(1)
    expect(api.patches()[0].body!.bar_color).toBe(blue.color)
    expect(modal()).toBeNull()
    // 再読み込み（GET）後も指定色
    expect(segs(rowOf('架空の木工事'))[0].style.background).toBe(rgb(paletteFromColor(blue.color).bg))
    act(() => root.unmount()); root = createRoot(container)
    await mount()
    expect(segs(rowOf('架空の木工事'))[0].style.background).toBe(rgb(paletteFromColor(blue.color).bg))
  })

  it('カラーピッカーで任意の色を選べる（大文字にそろえる）', async () => {
    const api = setupApi([ITEM])
    await mount()
    await openEdit('架空の木工事')
    setValue(container.querySelector('input[type="color"]') as HTMLInputElement, '#a1b2c3')
    expect(preview().textContent).toContain('指定の色 #A1B2C3')
    await submit()
    expect(api.patches()[0].body!.bar_color).toBe('#A1B2C3')
  })

  it('色に触れずにメモ・状態・日程を変えて保存 → bar_color は送らない（既存の色を保つ）', async () => {
    const api = setupApi([{ ...ITEM, bar_color: '#1FA393' }])
    await mount()
    await openEdit('架空の木工事')
    expect(preview().textContent).toContain('指定の色 #1FA393')
    setValue(container.querySelector('textarea') as HTMLTextAreaElement, '架空の新しいメモ')
    await submit()
    expect(api.patches()).toHaveLength(1)
    expect(api.patches()[0].body).toMatchObject({ memo: '架空の新しいメモ' })
    expect('bar_color' in api.patches()[0].body!).toBe(false)
    expect(segs(rowOf('架空の木工事'))[0].style.background).toBe(rgb(paletteFromColor('#1FA393').bg))
  })

  it('自動の色に戻す → bar_color: null', async () => {
    const api = setupApi([{ ...ITEM, bar_color: '#1FA393' }])
    await mount()
    await openEdit('架空の木工事')
    click(button('自動の色に戻す'))
    expect(preview().textContent).toContain('自動（大工の色）')
    await submit()
    expect(api.patches()[0].body!.bar_color).toBeNull()
    expect(segs(rowOf('架空の木工事'))[0].style.background).toBe(rgb(getCategoryPalette('大工').bg))
  })

  it('色を選んでからキャンセル → 保存しない・工程表の色は変わらない', async () => {
    const api = setupApi([ITEM])
    await mount()
    await openEdit('架空の木工事')
    click(container.querySelector('button[aria-label="塗装の色"]')!)
    click(button('キャンセル'))
    await flush()
    expect(modal()).toBeNull()
    expect(api.patches()).toHaveLength(0)
    expect(segs(rowOf('架空の木工事'))[0].style.background).toBe(rgb(getCategoryPalette('大工').bg))
  })

  it('保存に失敗（500）→ モーダルにエラー・工程表は元の色のまま（選んだ色を残さない）', async () => {
    const api = setupApi([ITEM], { patchStatus: 500 })
    await mount()
    const getsBefore = api.gets()
    await openEdit('架空の木工事')
    click(container.querySelector('button[aria-label="塗装の色"]')!)
    await submit()
    expect(modal()).not.toBeNull()
    expect(modal()!.textContent).toContain('保存できませんでした')
    expect(api.gets()).toBe(getsBefore)
    expect(segs(rowOf('架空の木工事'))[0].style.background).toBe(rgb(getCategoryPalette('大工').bg))
    // 閉じて開き直すと、保存されていない色は残っていない
    click(button('キャンセル')); await flush()
    await openEdit('架空の木工事')
    expect(button('自動（工種の色）').getAttribute('aria-pressed')).toBe('true')
  })

  it('不正な色を API が断った（400）→ エラーを表示し、工程表は変わらない', async () => {
    setupApi([ITEM], { patchStatus: 400, patchError: 'バーの色は #RRGGBB の形式で指定してください' })
    await mount()
    await openEdit('架空の木工事')
    click(container.querySelector('button[aria-label="電気の色"]')!)
    await submit()
    expect(modal()!.textContent).toContain('#RRGGBB の形式')
    expect(segs(rowOf('架空の木工事'))[0].style.background).toBe(rgb(getCategoryPalette('大工').bg))
  })

  it('色を指定して新規登録 → POST に bar_color。指定しなければ送らない', async () => {
    const api = setupApi([ITEM])
    await mount()
    click(button('工程を追加')); await flush()
    setValue(container.querySelector('form input') as HTMLInputElement, '架空の新規工程')
    click(container.querySelector('button[aria-label="外構の色"]')!)
    await submit()
    const outer = BAR_COLOR_PRESETS.find(p => p.label === '外構')!.color
    expect(api.posts()[0].body).toMatchObject({ name: '架空の新規工程', bar_color: outer })

    click(button('工程を追加')); await flush()
    setValue(container.querySelector('form input') as HTMLInputElement, '架空の色なし工程')
    await submit()
    expect('bar_color' in api.posts()[1].body!).toBe(false)
  })

  it('未採用の AI 工程案の編集モーダルには色の欄を出さない', async () => {
    setupApi([ITEM])
    await mount()
    click(button('✨ AIで工程案を作る')); await flush()
    setValue(container.querySelector('form input[type="date"]') as HTMLInputElement, '2026-12-21')
    await submit()
    await flush()
    click(rowOf('架空のAI案').querySelector('td')!); await flush()
    expect(modal()).not.toBeNull()
    expect(container.textContent).toContain('AI案を編集（確定前・DB未保存）')
    expect(container.querySelector('[aria-label="バーの色"]')).toBeNull()
  })
})
