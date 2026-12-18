/**
 * 休業日にかかる工程（休業日だけ／開始が休業日／終了が休業日）の移動・リサイズの計算。
 * 2026-12: 12/20・12/27 が日曜。日曜のみ休業（DEFAULT_CALENDAR）を基本とする
 */
import { describe, it, expect } from 'vitest'
import {
  getNonWorkingInfo, isValidNonWorkingDragResult, addDays, MAX_NONWORKING_SPAN_SLOTS,
  advanceWorkingSlots, advanceWorkingSlotsStrict, nextWorkingSlotStrict, previousWorkingSlotStrict, resizeItemTouchingNonWorking, touchesNonWorking, moveItemTouchingNonWorking, placeNonWorkingItemOn, anchorForResize,
  resizeItemStartByWorking, resizeItemEndByWorking, snapResizeStartToWorking, snapResizeEndToWorking,
  shiftItemByWorkingSlots, snapMoveToWorking, countWorkingSlots,
  DEFAULT_CALENDAR, type ItemDates, type ScheduleCalendarOptions,
} from '@/lib/services/schedule-slots'

const d = (s: string, sp: 'am' | 'pm', e: string, ep: 'am' | 'pm'): ItemDates => ({ start_date: s, start_period: sp, end_date: e, end_period: ep })
const SUN = DEFAULT_CALENDAR
const withHolidays = (...dates: string[]): ScheduleCalendarOptions => ({ nonWorkingWeekdays: [0], nonWorkingDates: dates })

describe('getNonWorkingInfo', () => {
  it('日曜の半日・1 日の工程は稼働スロット 0（1 に切り上げない）', () => {
    expect(getNonWorkingInfo(d('2026-12-20', 'pm', '2026-12-20', 'pm'), SUN)).toEqual({ workingSlots: 0, calendarSlots: 1, startOff: true, endOff: true, allOff: true, exceeded: false })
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
  it('移動量 0 はそのまま・休業日だけの工程は計算しない', () => {
    expect(moveItemTouchingNonWorking(startOff, 0, SUN)).toBe(startOff)
    const allOff = d('2026-12-20', 'am', '2026-12-20', 'pm')
    // 休業日だけの工程はこの関数では動かせない（計算中止）
    expect(moveItemTouchingNonWorking(allOff, 1, SUN)).toBeNull()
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

// ── 探索・計算の上限（長い休業・稼働日のない設定・長すぎる工程） ─────────────
const range = (from: string, days: number) => Array.from({ length: days }, (_, i) => addDays(from, i))

describe('上限に達したときは保存してよい結果にしない', () => {
  // 2027-01-04（月）から 40 日間（28 日を超える）の連続休業
  const LONG = withHolidays(...range('2027-01-04', 40))   // 1/4〜2/12。2/13（土）から稼働

  it('28 日を超える連続休業：休業の途中の工程を、休業の前の稼働日へ 1 日で置くのは OK', () => {
    const item = d('2027-01-20', 'am', '2027-01-20', 'pm')
    const r = placeNonWorkingItemOn(item, '2026-12-28', LONG)
    expect(r).toEqual(d('2026-12-28', 'am', '2026-12-28', 'pm'))
    expect(isValidNonWorkingDragResult(item, r!, 'place', LONG)).toBe(true)
  })

  it('28 日を超える連続休業：工期が休業をまたぐ配置は、探索の上限に達する → 計算中止（null）', () => {
    // 休業の中の 3 日工程を、休業の直前の土曜（1/2）へ置く → 残り 2 日分は休業明け（40 日後）まで探す必要がある
    const item = d('2027-01-20', 'am', '2027-01-22', 'pm')
    expect(placeNonWorkingItemOn(item, '2027-01-02', LONG)).toBeNull()
  })

  it('28 日を超える連続休業：開始が休業の初日の工程は、最初の稼働スロットを探しきれない → 保存しない', () => {
    const item = d('2027-01-04', 'am', '2027-02-15', 'pm')   // 終了は休業明け（稼働）
    expect(getNonWorkingInfo(item, LONG)).toMatchObject({ startOff: true, endOff: false, exceeded: false })
    expect(moveItemTouchingNonWorking(item, 1, LONG)).toBeNull()
  })

  it('稼働日が存在しない設定：どこへ置いても保存しない', () => {
    const NONE: ScheduleCalendarOptions = { nonWorkingWeekdays: [0, 1, 2, 3, 4, 5, 6], nonWorkingDates: [] }
    const item = d('2026-12-20', 'am', '2026-12-20', 'pm')
    expect(getNonWorkingInfo(item, NONE)).toMatchObject({ allOff: true })
    expect(placeNonWorkingItemOn(item, '2026-12-22', NONE)).toBeNull()
  })

  it('計算上限を超える長期工程：数えずに exceeded とし、移動・配置・リサイズの結果を保証しない', () => {
    const days = MAX_NONWORKING_SPAN_SLOTS / 2 + 10
    const item = d('2026-12-20', 'am', addDays('2026-12-20', days), 'pm')   // 開始が日曜
    const info = getNonWorkingInfo(item, SUN)!
    expect(info).toMatchObject({ exceeded: true, startOff: true, allOff: false })
    expect(moveItemTouchingNonWorking(item, 1, SUN)).toBeNull()
    expect(placeNonWorkingItemOn(item, '2026-12-22', SUN)).toBeNull()
    expect(resizeItemTouchingNonWorking(item, 'end', 1, SUN)).toBeNull()
    const moved = d('2026-12-21', 'am', addDays('2026-12-21', days), 'pm')
    expect(isValidNonWorkingDragResult(item, moved, 'move', SUN)).toBe(false)
    expect(isValidNonWorkingDragResult(item, { ...item, end_date: addDays(item.end_date, 1) }, 'resize-end', SUN)).toBe(false)
  })

  it('検査：開始 > 終了・稼働日でない端・工期の不一致・動かしていない端の変更は false', () => {
    const allOff = d('2026-12-20', 'am', '2026-12-20', 'pm')
    expect(isValidNonWorkingDragResult(allOff, d('2026-12-23', 'am', '2026-12-22', 'pm'), 'place', SUN)).toBe(false)
    expect(isValidNonWorkingDragResult(allOff, d('2026-12-22', 'am', '2026-12-22', 'am'), 'place', SUN)).toBe(false)   // 半日になった
    expect(isValidNonWorkingDragResult(allOff, d('2026-12-22', 'pm', '2026-12-23', 'am'), 'place', SUN)).toBe(false)   // AM/PM が変わった
    expect(isValidNonWorkingDragResult(allOff, d('2026-12-26', 'am', '2026-12-27', 'pm'), 'place', SUN)).toBe(false)   // 終了が日曜
    expect(isValidNonWorkingDragResult(allOff, d('2026-12-22', 'am', '2026-12-22', 'pm'), 'place', SUN)).toBe(true)
    const startOff = d('2026-12-20', 'am', '2026-12-22', 'pm')
    expect(isValidNonWorkingDragResult(startOff, d('2026-12-19', 'pm', '2026-12-22', 'pm'), 'resize-start', SUN)).toBe(true)
    expect(isValidNonWorkingDragResult(startOff, d('2026-12-19', 'pm', '2026-12-23', 'am'), 'resize-start', SUN)).toBe(false) // 終了が変わった
    const endOff = d('2026-12-18', 'am', '2026-12-20', 'pm')
    expect(isValidNonWorkingDragResult(endOff, d('2026-12-18', 'am', '2026-12-21', 'am'), 'resize-end', SUN)).toBe(true)
    expect(isValidNonWorkingDragResult(endOff, d('2026-12-18', 'pm', '2026-12-21', 'am'), 'resize-end', SUN)).toBe(false)     // 開始が変わった
  })
})

// ── 途中の探索が上限に達する（最終結果だけ見ると正しそうに見える）ケース ──────────
describe('途中の探索が上限に達したら、その時点で計算を中止する', () => {
  // 1/3（日）〜 2/12 を休業（41 日・82 スロット。探索の上限 56 スロットを超える）。2/13（土）から稼働
  const GAP = withHolidays(...range('2027-01-03', 41))
  const item = d('2027-01-02', 'pm', '2027-01-03', 'pm')   // 土 PM 〜 日 PM（稼働 1 スロット = 1/2 PM）

  it('再現：従来の advanceWorkingSlots は途中で打ち切られても 2/13 AM（本来は PM）を稼働日として返す', () => {
    const r = advanceWorkingSlots({ date: '2027-01-02', period: 'pm' }, 2, GAP)
    expect(r).toEqual({ date: '2027-02-13', period: 'am' })
    // 1 回目の探索だけでは休業明けに届かない
    expect(nextWorkingSlotStrict({ date: '2027-01-03', period: 'am' }, GAP)).toBeNull()
  })

  it('例：1/2 PM〜1/3 PM を稼働 2 スロット右へ → 計算中止（2/13 AM を保存しない）', () => {
    expect(getNonWorkingInfo(item, GAP)).toMatchObject({ workingSlots: 1, endOff: true, exceeded: false })
    expect(moveItemTouchingNonWorking(item, 2, GAP)).toBeNull()
    expect(advanceWorkingSlotsStrict({ date: '2027-01-02', period: 'pm' }, 2, GAP)).toBeNull()
  })

  it('稼働 1 スロット右（休業の手前で止まらず、すぐ休業明けを探す）も中止', () => {
    expect(moveItemTouchingNonWorking(item, 1, GAP)).toBeNull()
  })

  it('後退：休業明けの工程を休業の前へ戻す移動も、途中で上限に達したら中止', () => {
    const after = d('2027-02-12', 'am', '2027-02-13', 'pm')   // 開始が休業日（2/12）、稼働 = 2/13 AM・PM
    const old = advanceWorkingSlots({ date: '2027-02-13', period: 'am' }, -2, GAP)
    expect(old.date >= '2027-01-02').toBe(true)                // 従来は何かしらの日付を返す
    expect(moveItemTouchingNonWorking(after, -2, GAP)).toBeNull()
    expect(advanceWorkingSlotsStrict({ date: '2027-02-13', period: 'am' }, -2, GAP)).toBeNull()
    expect(previousWorkingSlotStrict({ date: '2027-02-12', period: 'pm' }, GAP)).toBeNull()
  })

  it('リサイズ：終了を延ばす（右）・開始を早める（左）も、途中で上限に達したら中止', () => {
    expect(resizeItemTouchingNonWorking(item, 'end', 2, GAP)).toBeNull()
    const after = d('2027-02-12', 'am', '2027-02-13', 'pm')
    expect(resizeItemTouchingNonWorking(after, 'start', -2, GAP)).toBeNull()
  })

  it('休業日だけの工程の配置も、工期の途中で上限に達したら中止', () => {
    const allOff = d('2027-01-10', 'am', '2027-01-10', 'pm')   // 休業の中の 1 日工程
    // 1/2 PM 開始にはならない（AM 開始を保つ）。1/2 AM・PM の 1 日なら休業をまたがないので OK
    expect(placeNonWorkingItemOn(allOff, '2027-01-02', GAP)).toEqual(d('2027-01-02', 'am', '2027-01-02', 'pm'))
    const twoDays = d('2027-01-10', 'am', '2027-01-11', 'pm')
    expect(placeNonWorkingItemOn(twoDays, '2027-01-02', GAP)).toBeNull()
  })

  it('探索が成功する範囲では、厳密版と従来の結果は同じ（日曜のみ休業・通常の工程の仕様は変えない）', () => {
    const starts = ['2026-12-14', '2026-12-18', '2026-12-19', '2026-12-21']
    for (const date of starts) for (const period of ['am', 'pm'] as const) for (const n of [-7, -3, -1, 0, 1, 2, 5, 9]) {
      expect(advanceWorkingSlotsStrict({ date, period }, n, SUN)).toEqual(advanceWorkingSlots({ date, period }, n, SUN))
    }
  })

  it('リサイズの結果は従来の resize → snap と同じ（探索が成功する範囲）', () => {
    const startOff = d('2026-12-20', 'am', '2026-12-22', 'pm')
    for (const n of [-3, -1, 1, 2, 3, 6]) {
      const old = snapResizeStartToWorking(resizeItemStartByWorking(anchorForResize(startOff, 'start', SUN), n, SUN), SUN)
      expect(resizeItemTouchingNonWorking(startOff, 'start', n, SUN)).toEqual(old)
    }
    const endOff = d('2026-12-18', 'am', '2026-12-20', 'pm')
    for (const n of [-4, -1, 1, 2, 5]) {
      const old = snapResizeEndToWorking(resizeItemEndByWorking(anchorForResize(endOff, 'end', SUN), n, SUN), SUN)
      expect(resizeItemTouchingNonWorking(endOff, 'end', n, SUN)).toEqual(old)
    }
  })
})
