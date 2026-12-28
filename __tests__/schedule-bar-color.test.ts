/**
 * 工程バーの色（bar_color）の検証・配色の作り方・表示の優先順位
 */
import { describe, it, expect } from 'vitest'
import {
  parseBarColorInput, isValidBarColor, paletteFromColor, getBarPalette, getCategoryPalette, contrastRatio,
  BAR_COLOR_PRESETS, BAR_TEXT_MIN_CONTRAST, DEFAULT_PALETTE, SCHEDULE_CATEGORIES,
} from '@/lib/services/schedule-timeline-style'

describe('parseBarColorInput（API に送られた色）', () => {
  it('省略は変更なし・null は自動に戻す・#RRGGBB は大文字にそろえる', () => {
    expect(parseBarColorInput(undefined)).toEqual({ ok: true, value: undefined })
    expect(parseBarColorInput(null)).toEqual({ ok: true, value: null })
    expect(parseBarColorInput('#3b82f6')).toEqual({ ok: true, value: '#3B82F6' })
    expect(parseBarColorInput('#3B82F6')).toEqual({ ok: true, value: '#3B82F6' })
  })
  it('不正な値（短縮形・色名・桁違い・前後の空白・# なし・数値・オブジェクト・空文字）は断る', () => {
    for (const bad of ['#FFF', 'red', '#3B82F6FF', ' #3B82F6', '#3B82F6 ', '3B82F6', '#GGGGGG', '', 123, {}, [], true]) {
      expect(parseBarColorInput(bad)).toEqual({ ok: false })
    }
  })
})

describe('選択肢の色', () => {
  it('既存の配色から 10 色・すべて有効・重複なし', () => {
    expect(BAR_COLOR_PRESETS).toHaveLength(10)
    expect(BAR_COLOR_PRESETS.every(p => isValidBarColor(p.color))).toBe(true)
    expect(new Set(BAR_COLOR_PRESETS.map(p => p.color)).size).toBe(10)
    // 工種の色見本（accent）と同じ色
    for (const c of SCHEDULE_CATEGORIES.filter(c => c !== 'その他')) {
      expect(BAR_COLOR_PRESETS.map(p => p.color)).toContain(getCategoryPalette(c).accent.toUpperCase())
    }
  })
})

describe('paletteFromColor（指定色から読みやすい配色を作る）', () => {
  const samples = [
    ...BAR_COLOR_PRESETS.map(p => p.color),
    '#000000', '#FFFFFF', '#FFFF00', '#00FF00', '#00FFFF', '#FF0000', '#0000FF', '#FF00FF',
    '#808080', '#7F7F00', '#123456', '#FEDCBA', '#F5F5DC', '#1E3A5F', '#DC2626',
  ]
  it('どの色でも、文字と背景のコントラスト比は 4.5 以上', () => {
    for (const c of samples) {
      const p = paletteFromColor(c)
      expect(contrastRatio(p.text, p.bg), c).toBeGreaterThanOrEqual(BAR_TEXT_MIN_CONTRAST)
    }
  })
  it('色見本（accent）は指定色そのもの。白に近い色は見えるように少し暗くする', () => {
    expect(paletteFromColor('#3B82F6').accent).toBe('#3B82F6')
    expect(paletteFromColor('#FFFFFF').accent).not.toBe('#FFFFFF')
    expect(contrastRatio(paletteFromColor('#FFFFFF').accent, '#FFFFFF')).toBeGreaterThan(1.5)
  })
  it('すべて #RRGGBB・同じ色には同じオブジェクト（大文字・小文字も同じ）', () => {
    for (const c of samples) {
      const p = paletteFromColor(c)
      for (const v of [p.bg, p.border, p.text, p.accent]) expect(v).toMatch(/^#[0-9A-F]{6}$/)
    }
    expect(paletteFromColor('#3b82f6')).toBe(paletteFromColor('#3B82F6'))
  })
})

describe('getBarPalette（表示の優先順位）', () => {
  it('1. 有効な指定色 → 2. 工種の色 → 3. 未分類の既定色', () => {
    expect(getBarPalette('大工', '#3B82F6')).toBe(paletteFromColor('#3B82F6'))
    expect(getBarPalette('大工', null)).toBe(getCategoryPalette('大工'))
    expect(getBarPalette(null, null)).toBe(DEFAULT_PALETTE)
    expect(getBarPalette('防水', undefined)).toBe(DEFAULT_PALETTE)
  })
  it('不正な指定色は無視して工種の色（DB の制約をすり抜けた値があっても表示を崩さない）', () => {
    expect(getBarPalette('電気', 'red')).toBe(getCategoryPalette('電気'))
    expect(getBarPalette('電気', '#FFF')).toBe(getCategoryPalette('電気'))
    expect(getBarPalette('電気', '')).toBe(getCategoryPalette('電気'))
  })
})
