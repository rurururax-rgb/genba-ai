/**
 * 工程表タイムラインの表示用ヘルパー（工種の配色・透明度・バー内の文字の出し分け）
 */
import { describe, it, expect } from 'vitest'
import {
  getCategoryPalette, normalizeCategory, withAlpha, planBarLabel, shortenMemo, buildBarTooltip,
  DEFAULT_PALETTE, SCHEDULE_CATEGORIES, MEMO_MAX_CHARS,
} from '@/lib/services/schedule-timeline-style'
import { SLOT_WIDTH, NON_WORKING_WIDTH } from '@/lib/services/schedule-slots'

describe('getCategoryPalette', () => {
  it('既知の工種はそれぞれ違う色（その他は既定色）', () => {
    const named = SCHEDULE_CATEGORIES.filter(c => c !== 'その他')
    const bgs = named.map(c => getCategoryPalette(c).bg)
    expect(new Set(bgs).size).toBe(named.length)
    expect(bgs).not.toContain(DEFAULT_PALETTE.bg)
    expect(getCategoryPalette('その他')).toEqual(DEFAULT_PALETTE)
  })

  it('空・null・未知の工種は既定色', () => {
    expect(getCategoryPalette(null)).toEqual(DEFAULT_PALETTE)
    expect(getCategoryPalette(undefined)).toEqual(DEFAULT_PALETTE)
    expect(getCategoryPalette('')).toEqual(DEFAULT_PALETTE)
    expect(getCategoryPalette('   ')).toEqual(DEFAULT_PALETTE)
    expect(getCategoryPalette('防水')).toEqual(DEFAULT_PALETTE)
  })

  it('前後の空白・工種名を含む表記（電気工事など）も同じ色', () => {
    expect(getCategoryPalette(' 大工 ')).toEqual(getCategoryPalette('大工'))
    expect(getCategoryPalette('電気工事')).toEqual(getCategoryPalette('電気'))
    expect(normalizeCategory('設備配管')).toBe('設備')
    expect(normalizeCategory('防水')).toBeNull()
  })

  it('継承プロパティ名（constructor・__proto__・toString・hasOwnProperty など）は工種と誤認せず既定色', () => {
    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'isPrototypeOf', ' constructor ']) {
      expect(normalizeCategory(name)).toBeNull()
      const p = getCategoryPalette(name)
      expect(p).toBe(DEFAULT_PALETTE)
      for (const v of [p.bg, p.border, p.text, p.accent]) expect(v).toMatch(/^#[0-9A-F]{6}$/i)
    }
  })

  it('色はすべて正しい #RRGGBB', () => {
    for (const c of [...SCHEDULE_CATEGORIES, null]) {
      const p = getCategoryPalette(c)
      for (const v of [p.bg, p.border, p.text, p.accent]) expect(v).toMatch(/^#[0-9A-F]{6}$/i)
    }
  })
})

describe('withAlpha（休業日セルのバー背景）', () => {
  it('#RRGGBB・#RGB を rgba() にする', () => {
    expect(withAlpha('#EFF6FF', 0.5)).toBe('rgba(239, 246, 255, 0.5)')
    expect(withAlpha('#fff', 0.7)).toBe('rgba(255, 255, 255, 0.7)')
  })
  it('以前の不正な色（# を外しただけ）にならない', () => {
    expect(withAlpha('#EFF6FF', 0.7)).not.toBe('EFF6FF')
    expect(withAlpha('#EFF6FF', 0.7)).toMatch(/^rgba\(/)
  })
  it('解釈できない色はそのまま・透明度は 0〜1 に収める', () => {
    expect(withAlpha('red', 0.5)).toBe('red')
    expect(withAlpha('#000000', 3)).toBe('rgba(0, 0, 0, 1)')
    expect(withAlpha('#000000', -1)).toBe('rgba(0, 0, 0, 0)')
  })
})

describe('planBarLabel（バーの幅とバー内の文字）', () => {
  const halfDay = SLOT_WIDTH
  const oneDay = SLOT_WIDTH * 2
  const threeDays = SLOT_WIDTH * 6

  it('半日のバーには業者名・メモを出さない', () => {
    const p = planBarLabel(halfDay, '架空工務店', '注意事項')
    expect(p.showVendor).toBe(false)
    expect(p.showMemo).toBe(false)
    expect(p.memo).toBeNull()
  })

  it('1 日のバーは工程名・業者名まで、メモは出さない', () => {
    const p = planBarLabel(oneDay, '架空工務店', '注意事項')
    expect(p.showName).toBe(true)
    expect(p.showVendor).toBe(true)
    expect(p.showMemo).toBe(false)
  })

  it('3 日のバーはメモも出す', () => {
    const p = planBarLabel(threeDays, '架空工務店', '注意事項')
    expect(p.showMemo).toBe(true)
    expect(p.memo).toBe('注意事項')
  })

  it('業者名が空ならバー内に業者名を出さない（空白を作らない）', () => {
    expect(planBarLabel(threeDays, '', null).showVendor).toBe(false)
    expect(planBarLabel(threeDays, '  ', null).showVendor).toBe(false)
    expect(planBarLabel(threeDays, null, '   ').showMemo).toBe(false)
  })

  it('文字幅はバーの幅を超えない（隣の列にはみ出さない）', () => {
    for (const w of [0, 10, halfDay, halfDay + NON_WORKING_WIDTH, oneDay, threeDays, 2000]) {
      const p = planBarLabel(w, 'v', 'm')
      expect(p.widthPx).toBeGreaterThanOrEqual(0)
      expect(p.widthPx).toBeLessThan(Math.max(w, 1))
    }
  })
})

describe('shortenMemo', () => {
  it('長文は最大文字数で切って … を付ける', () => {
    const long = 'あ'.repeat(MEMO_MAX_CHARS + 20)
    const s = shortenMemo(long)!
    expect(Array.from(s).length).toBe(MEMO_MAX_CHARS + 1)
    expect(s.endsWith('…')).toBe(true)
  })
  it('複数行は最初の行だけ（続きがあることを示す）', () => {
    expect(shortenMemo('\n  1行目  \n2行目')).toBe('1行目…')
    expect(shortenMemo('1行だけ')).toBe('1行だけ')
  })
  it('空なら null', () => {
    expect(shortenMemo(null)).toBeNull()
    expect(shortenMemo(' \n ')).toBeNull()
  })
})

describe('buildBarTooltip', () => {
  it('全文のメモ・業者未定・重複の注意を含む', () => {
    const t = buildBarTooltip({ name: '内装', vendorName: null, memo: '長いメモ\n2行目', conflicted: true, statusLabel: '予定' })
    expect(t).toContain('業者: 業者未定')
    expect(t).toContain('メモ: 長いメモ\n2行目')
    expect(t).toContain('⚠')
    expect(t).toContain('状態: 予定')
  })
  it('AI 案の印・空の項目は省く', () => {
    const t = buildBarTooltip({ name: '解体', isDraft: true, vendorName: '架空解体', category: '' })
    expect(t.startsWith('[AI案] 解体')).toBe(true)
    expect(t).not.toContain('工種:')
    expect(t).not.toContain('メモ:')
  })
})
