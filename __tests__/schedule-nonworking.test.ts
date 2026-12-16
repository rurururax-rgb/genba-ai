/**
 * 休業日にかかる工程（休業日だけ／開始が休業日／終了が休業日）の移動・リサイズの計算。
 * 2026-12: 12/20・12/27 が日曜。日曜のみ休業（DEFAULT_CALENDAR）を基本とする
 */
import { describe, it, expect } from 'vitest'
import {
  getNonWorkingInfo, touchesNonWorking, moveItemTouchingNonWorking, placeNonWorkingItemOn, anchorForResize,
  resizeItemStartByWorking, resizeItemEndByWorking, snapResizeStartToWorking, snapResizeEndToWorking,
  shiftItemByWorkingSlots, snapMoveToWorking, countWorkingSlots,
  DEFAULT_CALENDAR, type ItemDates, type ScheduleCalendarOptions,
} from '@/lib/services/schedule-slots'

const d = (s: string, sp: 'am' | 'pm', e: string, ep: 'am' | 'pm'): ItemDates => ({ start_date: s, start_period: sp, end_date: e, end_period: ep })
const SUN = DEFAULT_CALENDAR
const withHolidays = (...dates: string[]): ScheduleCalendarOptions => ({ nonWorkingWeekdays: [0], nonWorkingDates: dates })

describe('getNonWorkingInfo', () => {
  it('日曜の半日・1 日の工程は稼働スロット 0（1 に切り上げない）', () => {
    expect(getNonWorkingInfo(d('2026-12-20', 'pm', '2026-12-20', 'pm'), SUN)).toEqual({ workingSlots: 0, calendarSlots: 1, startOff: true, endOff: true, allOff: true })
    expect(getNonWorkingInfo(d('2026-12-20', 'am', '2026-12-20', 'pm'), SUN)).toMatchObject({ workingSlots: 0, calendarSlots: 2, allOff: true })
    // 既存の countWorkingSlots は 1 を返す（これが 1 日工程を半日にしてしまう原因）
    expect(countWorkingSlots('2026-12-20', 'am', '2026-12-20', 'pm', SUN)).toBe(1)
  })
  it('開始のみ・終了のみ休業日', () => {
    const s = getNonWorkingInfo(d('2026-12-20', 'am', '2026-12-21', 'pm'), SUN)!
    expect(s).toMatchObject({ workingSlots: 2, startOff: true, endOff: false, allOff: false })
    expect(touchesNonWorking(s)).toBe(true)
    const e = getNonWorkingInfo(d('2026-12-19', 'am', '2026-12-20', 'pm'), SUN)!
    expect(e).toMatchObject({ workingSlots: 2, startOff: false, endOff: true, allOff: false })
  })
  it('稼働日どうしで日曜をまたぐ工程は対象外（従来の計算を使う）', () => {
    const i = getNonWorkingInfo(d('2026-12-19', 'am', '2026-12-21', 'pm'), SUN)!
    expect(i).toMatchObject({ workingSlots: 4, startOff: false, endOff: false, allOff: false })
    expect(touchesNonWorking(i)).toBe(false)
  })
  it('日付が無い・開始 > 終了は null', () => {
    expect(getNonWorkingInfo(d('', 'am', '', 'pm'), SUN)).toBeNull()
    expect(getNonWorkingInfo(d('2026-12-22', 'am', '2026-12-21', 'pm'), SUN)).toBeNull()
  })
})

describe('placeNonWorkingItemOn（休業日だけの工程を稼働日へ）', () => {
  it('日曜の 1 日工程 → 稼働日の 1 日（AM〜PM のまま。半日にならない）', () => {
    expect(placeNonWorkingItemOn(d('2026-12-20', 'am', '2026-12-20', 'pm'), '2026-12-22', SUN)).toEqual(d('2026-12-22', 'am', '2026-12-22', 'pm'))
    expect(placeNonWorkingItemOn(d('2026-12-20', 'am', '2026-12-20', 'pm'), '2026-12-18', SUN)).toEqual(d('2026-12-18', 'am', '2026-12-18', 'pm'))
  })
  it('日曜の半日工程 → 半日（AM/PM を保つ）', () => {
    expect(placeNonWorkingItemOn(d('2026-12-20', 'pm', '2026-12-20', 'pm'), '2026-12-22', SUN)).toEqual(d('2026-12-22', 'pm', '2026-12-22', 'pm'))
    expect(placeNonWorkingItemOn(d('2026-12-20', 'am', '2026-12-20', 'am'), '2026-12-22', SUN)).toEqual(d('2026-12-22', 'am', '2026-12-22', 'am'))
  })
  it('PM 開始で翌日 AM まで（1 日分）は、PM 開始の 2 スロットのまま', () => {
    // 12/20 PM 〜 12/20 PM は日曜。12/19 は土曜（稼働）なので 12/20 PM〜12/20 PM の半日と区別して、
    // 個別休業日を使う：12/23 PM 〜 12/24 AM（両日休業）
    const opts = withHolidays('2026-12-23', '2026-12-24')
    expect(placeNonWorkingItemOn(d('2026-12-23', 'pm', '2026-12-24', 'am'), '2026-12-25', opts)).toEqual(d('2026-12-25', 'pm', '2026-12-26', 'am'))
  })
  it('個別休業日の工程', () => {
    const opts = withHolidays('2026-12-23')
    expect(placeNonWorkingItemOn(d('2026-12-23', 'am', '2026-12-23', 'pm'), '2026-12-24', opts)).toEqual(d('2026-12-24', 'am', '2026-12-24', 'pm'))
  })
  it('連続する休業日の工程（3 日）→ 稼働日 3 日分、間の休業日は飛ばす', () => {
    const opts = withHolidays('2026-12-29', '2026-12-30', '2026-12-31')
    // 12/28（月）から 6 スロット：12/28・1/1・1/2（12/29〜31 は休業）
    expect(placeNonWorkingItemOn(d('2026-12-29', 'am', '2026-12-31', 'pm'), '2026-12-28', opts)).toEqual(d('2026-12-28', 'am', '2027-01-02', 'pm'))
  })
  it('移動先が休業日なら、その後の最初の稼働日', () => {
    expect(placeNonWorkingItemOn(d('2026-12-20', 'am', '2026-12-20', 'pm'), '2026-12-27', SUN)).toEqual(d('2026-12-28', 'am', '2026-12-28', 'pm'))
  })
})

describe('moveItemTouchingNonWorking（開始または終了が休業日）', () => {
  const startOff = d('2026-12-20', 'am', '2026-12-21', 'pm')  // 日 AM 〜 月 PM（稼働 2 = 月曜 1 日）
  const endOff   = d('2026-12-19', 'am', '2026-12-20', 'pm')  // 土 AM 〜 日 PM（稼働 2 = 土曜 1 日）

  it('開始が休業日：最初の稼働スロットから動かし、稼働スロット数を保つ', () => {
    expect(moveItemTouchingNonWorking(startOff, 1, SUN)).toEqual(d('2026-12-21', 'pm', '2026-12-22', 'am'))
    expect(moveItemTouchingNonWorking(startOff, 2, SUN)).toEqual(d('2026-12-22', 'am', '2026-12-22', 'pm'))
    expect(moveItemTouchingNonWorking(startOff, -2, SUN)).toEqual(d('2026-12-19', 'am', '2026-12-19', 'pm'))
  })
  it('従来の計算（shift → snapMoveToWorking）では +1 しても動かず日曜だけ消えていた', () => {
    const old = snapMoveToWorking(startOff, shiftItemByWorkingSlots(startOff, 1, SUN), SUN)
    expect(old).toEqual(d('2026-12-21', 'am', '2026-12-21', 'pm'))
  })
  it('終了が休業日', () => {
    expect(moveItemTouchingNonWorking(endOff, 1, SUN)).toEqual(d('2026-12-19', 'pm', '2026-12-21', 'am'))
    expect(moveItemTouchingNonWorking(endOff, 2, SUN)).toEqual(d('2026-12-21', 'am', '2026-12-21', 'pm'))
  })
  it('移動量 0・休業日だけの工程はそのまま', () => {
    expect(moveItemTouchingNonWorking(startOff, 0, SUN)).toBe(startOff)
    const allOff = d('2026-12-20', 'am', '2026-12-20', 'pm')
    expect(moveItemTouchingNonWorking(allOff, 1, SUN)).toBe(allOff)
  })
  it('休業日設定の変更で開始が休業日になった工程（12/23 を休業日に追加）', () => {
    const opts = withHolidays('2026-12-23')
    const item = d('2026-12-23', 'am', '2026-12-24', 'pm')
    expect(getNonWorkingInfo(item, opts)).toMatchObject({ startOff: true, workingSlots: 2 })
    expect(moveItemTouchingNonWorking(item, 2, opts)).toEqual(d('2026-12-25', 'am', '2026-12-25', 'pm'))
  })
})

describe('anchorForResize（休業日の端からのリサイズ）', () => {
  it('開始が休業日：開始のリサイズは最初の稼働スロットから。終了は変えない', () => {
    const item = d('2026-12-20', 'am', '2026-12-22', 'pm')
    const a = anchorForResize(item, 'start', SUN)
    expect(a).toEqual(d('2026-12-21', 'am', '2026-12-22', 'pm'))
    expect(snapResizeStartToWorking(resizeItemStartByWorking(a, 1, SUN), SUN)).toEqual(d('2026-12-21', 'pm', '2026-12-22', 'pm'))
    expect(snapResizeStartToWorking(resizeItemStartByWorking(a, -1, SUN), SUN)).toEqual(d('2026-12-19', 'pm', '2026-12-22', 'pm'))
  })
  it('終了が休業日：終了のリサイズは最後の稼働スロットから。開始は変えない', () => {
    const item = d('2026-12-18', 'am', '2026-12-20', 'pm')
    const a = anchorForResize(item, 'end', SUN)
    expect(a).toEqual(d('2026-12-18', 'am', '2026-12-19', 'pm'))
    expect(snapResizeEndToWorking(resizeItemEndByWorking(a, 1, SUN), SUN)).toEqual(d('2026-12-18', 'am', '2026-12-21', 'am'))
    expect(snapResizeEndToWorking(resizeItemEndByWorking(a, -1, SUN), SUN)).toEqual(d('2026-12-18', 'am', '2026-12-19', 'am'))
  })
  it('開始・終了とも稼働スロット上の工程は変えない', () => {
    const item = d('2026-12-18', 'pm', '2026-12-22', 'am')
    expect(anchorForResize(item, 'start', SUN)).toEqual(item)
    expect(anchorForResize(item, 'end', SUN)).toEqual(item)
  })
})
