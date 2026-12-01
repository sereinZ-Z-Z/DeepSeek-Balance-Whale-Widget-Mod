// 记账内核的行为测试（lib/accounting.mjs）。
//
// 为什么单独有这份：test/fork-invariants.test.mjs 只断言「二改增量还在不在」（源码字符串），
// 一条都不算钱。而 accounting.mjs 是唯一决定「今日已用 / 余额 / 待核对」显示多少的地方，
// 它算错了不会抛异常，只会安静地显示一个错的数字 —— 这类问题只能靠纯函数单测兜住。
//
// 全部用固定时间戳（不读系统时钟），北京时间 = UTC+8，与本机时区无关。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  addMoney, sumMoney, preciseMoney, moneyUnits,
  beijingDay, dayOffset, partialDayInfo,
  observeBalance, reconcileBalance, balanceSummary,
  bookBreakdown, accountingDays, daySummary, eventEstimate,
} from '../lib/accounting.mjs'

// 2026-11-28 00:00:00 +08:00
const D0 = Date.UTC(2026, 10, 27, 16, 0, 0)
const D1 = Date.UTC(2026, 10, 28, 16, 0, 0) // 2026-11-29 00:00 +08
const MIN = 60 * 1000

function fresh() { return {} }

// ---- 金额单位：所有比较都走整数 1e-8，不允许浮点累加 ----

test('金额：0.1 + 0.2 精确等于 0.3', () => {
  assert.equal(addMoney(0.1, 0.2), 0.3)
})

test('金额：累加 100 次 0.01 不漂移', () => {
  const vals = Array.from({ length: 100 }, () => 0.01)
  assert.equal(sumMoney(vals), 1)
})

test('金额：非数字 / Infinity / NaN 一律拒绝', () => {
  assert.throws(() => moneyUnits('abc'))
  assert.throws(() => moneyUnits(Infinity))
  assert.throws(() => moneyUnits(NaN))
})

test('金额：preciseMoney 抹掉 8 位之后的噪声', () => {
  assert.equal(preciseMoney(1.234567894999), 1.23456789)
})

// ---- 北京时间日期：跨零点的分界必须落在 UTC 16:00 ----

test('日期：UTC 15:59:59 仍算当天，16:00:00 进次日', () => {
  assert.equal(beijingDay(Date.UTC(2026, 10, 27, 15, 59, 59)), '2026-11-27')
  assert.equal(beijingDay(Date.UTC(2026, 10, 27, 16, 0, 0)), '2026-11-28')
})

test('日期：dayOffset 跨月、跨年都正确', () => {
  assert.equal(dayOffset('2026-11-30', 1), '2026-12-01')
  assert.equal(dayOffset('2026-12-31', 1), '2027-01-01')
  assert.equal(dayOffset('2026-03-01', -1), '2026-02-28')
})

// ---- 观测：把「余额变化」翻译成借/贷 ----

test('观测：当日首笔以当前余额为起点，不计消费', () => {
  const l = fresh()
  const s = observeBalance(l, { at: D0, balance: 100, currency: 'CNY', scope: 'k1' })
  assert.equal(s.openingBalance, 100)
  assert.equal(s.currentBalance, 100)
  assert.equal(s.amount, 0)
  assert.equal(s.source, 'balance-observed')
})

test('观测：余额下降累加为消费，todayUsage 与 history 同步', () => {
  const l = fresh()
  observeBalance(l, { at: D0, balance: 100, currency: 'CNY', scope: 'k1' })
  const s = observeBalance(l, { at: D0 + 10 * MIN, balance: 92.5, currency: 'CNY', scope: 'k1' })
  assert.equal(s.observedDecrease, 7.5)
  assert.equal(s.amount, 7.5)
  assert.equal(l.todayUsage, 7.5)
  assert.equal(l.history['2026-11-28'], 7.5)
  assert.equal(s.needsReview, false)
})

test('观测：余额上升记为待核对的到账，不当作负消费', () => {
  const l = fresh()
  observeBalance(l, { at: D0, balance: 50, currency: 'CNY', scope: 'k1' })
  const s = observeBalance(l, { at: D0 + 5 * MIN, balance: 250, currency: 'CNY', scope: 'k1' })
  assert.equal(s.observedIncrease, 200)
  assert.equal(s.amount, 0, '到账不能抵成负消费')
  assert.equal(s.needsReview, true)
  assert.equal(s.source, 'balance-needs-review')
})

test('观测：重复或倒序的时间戳被丢弃，数字不变', () => {
  const l = fresh()
  observeBalance(l, { at: D0 + 10 * MIN, balance: 100, currency: 'CNY', scope: 'k1' })
  const s = observeBalance(l, { at: D0 + 10 * MIN, balance: 1, currency: 'CNY', scope: 'k1' })
  assert.equal(s.amount, 0)
  assert.equal(l.lastBalance, 100)
})

test('观测：跨天后新的一行以自己的余额为起点，前一天账目不动', () => {
  const l = fresh()
  observeBalance(l, { at: D0, balance: 100, currency: 'CNY', scope: 'k1' })
  observeBalance(l, { at: D0 + 60 * MIN, balance: 90, currency: 'CNY', scope: 'k1' })
  const s = observeBalance(l, { at: D1, balance: 80, currency: 'CNY', scope: 'k1' })
  assert.equal(s.day, '2026-11-29')
  assert.equal(s.openingBalance, 80)
  assert.equal(s.amount, 0)
  assert.equal(balanceSummary(l, '2026-11-28').amount, 10)
})

test('观测：非法币种 / 非法账户标识被拒绝', () => {
  assert.throws(() => observeBalance(fresh(), { at: D0, balance: 1, currency: 'CN', scope: 'k1' }))
  assert.throws(() => observeBalance(fresh(), { at: D0, balance: 1, currency: 'CNY', scope: 'a b/c' }))
})

// ---- 换 key：旧账本不能消失（issue #163） ----

test('换 key：日期并集包含旧账本，快照按本拆分且当前本排最前', () => {
  const l = fresh()
  observeBalance(l, { at: D0, balance: 100, currency: 'CNY', scope: 'oldkey' })
  observeBalance(l, { at: D0 + 30 * MIN, balance: 95, currency: 'CNY', scope: 'oldkey' })
  observeBalance(l, { at: D0 + 40 * MIN, balance: 10, currency: 'CNY', scope: 'newkey' })

  assert.deepEqual(accountingDays(l), ['2026-11-28'])
  const rows = bookBreakdown(l, '2026-11-28')
  assert.equal(rows.length, 2)
  assert.equal(rows[0].scope, 'newkey-CNY')
  assert.equal(rows[0].active, true)
  assert.equal(rows.find(r => r.scope === 'oldkey-CNY').amount, 5)

  const d = daySummary(l, '2026-11-28')
  assert.equal(d.source, 'balance-observed')
  assert.equal(d.otherBookAmount, 5)
  assert.match(d.historyHint, /另有 1 个历史记账本/)
})

test('换 key：当前本没有这天时显示历史账户，而不是退化成本地估算 ¥0.00', () => {
  const l = fresh()
  observeBalance(l, { at: D0, balance: 100, currency: 'CNY', scope: 'oldkey' })
  observeBalance(l, { at: D0 + 30 * MIN, balance: 88, currency: 'CNY', scope: 'oldkey' })
  observeBalance(l, { at: D1, balance: 10, currency: 'CNY', scope: 'newkey' })

  const d = daySummary(l, '2026-11-28')
  assert.equal(d.source, 'balance-observed-other-account')
  assert.equal(d.amount, 12)
  assert.equal(d.label, '已观测消费 · 历史账户')
})

// ---- 校正 ----

function correctedLedger() {
  const l = fresh()
  observeBalance(l, { at: D0, balance: 100, currency: 'CNY', scope: 'k1' })
  observeBalance(l, { at: D0 + 60 * MIN, balance: 90, currency: 'CNY', scope: 'k1' })
  return l
}

test('校正：消费 = 起点 + 到账 - 其它扣减 - 期末余额', () => {
  const l = correctedLedger()
  const rev = balanceSummary(l, '2026-11-28').revision
  const s = reconcileBalance(l, {
    day: '2026-11-28', revision: rev, action: 'apply', confirmed: true,
    credits: '20', otherDebits: '2',
  }, D0 + 2 * 60 * MIN)
  assert.equal(s.amount, 28) // 100 + 20 - 2 - 90
  assert.equal(s.source, 'balance-corrected')
  assert.equal(s.credits, 20)
  assert.equal(s.otherDebits, 2)
  assert.equal(l.history['2026-11-28'], 28)
})

test('校正：revision 过期时报 409，不静默覆盖', () => {
  const l = correctedLedger()
  const rev = balanceSummary(l, '2026-11-28').revision
  reconcileBalance(l, { day: '2026-11-28', revision: rev, action: 'apply', confirmed: true, credits: '0' }, D0 + 2 * 60 * MIN)
  assert.throws(() => reconcileBalance(l, {
    day: '2026-11-28', revision: rev, action: 'apply', confirmed: true, credits: '0',
  }, D0 + 3 * 60 * MIN), (e) => e.status === 409)
})

test('校正：未勾选确认、或校正后为负、或金额格式非法，都要拒绝', () => {
  const l = correctedLedger()
  const rev = balanceSummary(l, '2026-11-28').revision
  const base = { day: '2026-11-28', revision: rev, action: 'apply' }
  assert.throws(() => reconcileBalance(l, { ...base, credits: '0' }, D0))          // 未确认
  assert.throws(() => reconcileBalance(l, { ...base, confirmed: true, credits: '0', otherDebits: '99' }, D0)) // 负数
  assert.throws(() => reconcileBalance(l, { ...base, confirmed: true, credits: '1.123456789' }, D0)) // 9 位小数
  assert.throws(() => reconcileBalance(l, { ...base, confirmed: true, credits: '-1' }, D0))
  assert.throws(() => reconcileBalance(l, { ...base, confirmed: true, credits: 'abc' }, D0))
  assert.throws(() => reconcileBalance(l, { ...base, confirmed: true }, D0))       // 到账必填
})

test('校正：撤销（reset）后回到观测值，且保留操作日志', () => {
  const l = correctedLedger()
  const rev = balanceSummary(l, '2026-11-28').revision
  reconcileBalance(l, { day: '2026-11-28', revision: rev, action: 'apply', confirmed: true, credits: '5' }, D0 + MIN)
  const rev2 = balanceSummary(l, '2026-11-28').revision
  const s = reconcileBalance(l, { day: '2026-11-28', revision: rev2, action: 'reset' }, D0 + 2 * MIN)
  assert.equal(s.amount, 10)
  assert.equal(s.source, 'balance-observed')
  assert.equal(l.accounting.books['k1-CNY'].days['2026-11-28'].correctionLog.length, 2)
})

test('校正：没有观测记录的日子不允许凭空校正', () => {
  assert.throws(() => reconcileBalance(correctedLedger(), {
    day: '2026-11-27', revision: 'x', action: 'apply', confirmed: true, credits: '0',
  }), /没有余额观测记录/)
})

// ---- 降级链：观测 > 历史账户 > 旧版记录 > 事件估算 ----

test('降级：没有观测时用事件单价估算，并标记为本地估算', () => {
  const l = { events: [{ day: '2026-11-28', cost: 0.3 }, { day: '2026-11-28', cost: 0.2 }, { day: '2026-11-27', cost: 9 }] }
  assert.equal(eventEstimate(l, '2026-11-28'), 0.5)
  const d = daySummary(l, '2026-11-28')
  assert.equal(d.source, 'events')
  assert.equal(d.amount, 0.5)
  assert.equal(d.label, '本地估算')
  assert.equal(d.partialDay, true)
})

test('降级：旧版历史里的 0 也算显式记录，不能被估算值盖掉', () => {
  const l = { history: { '2026-11-28': 0 }, events: [{ day: '2026-11-28', cost: 3 }] }
  const d = daySummary(l, '2026-11-28')
  assert.equal(d.source, 'legacy')
  assert.equal(d.amount, 0)
})

// ---- 部分数据判定（issue #184） ----

test('部分数据：起点缺口或末尾缺口超过 10 分钟才标记', () => {
  const day = '2026-11-28'
  const start = Date.parse(day + 'T00:00:00+08:00')
  const okRow = { firstAt: start + 2 * MIN, lastAt: start + 24 * 60 * MIN - 2 * MIN }
  assert.equal(partialDayInfo(day, okRow, start + 24 * 60 * MIN).partialDay, false)

  const lateStart = { firstAt: start + 30 * MIN, lastAt: start + 24 * 60 * MIN }
  assert.equal(partialDayInfo(day, lateStart, start + 24 * 60 * MIN).partialDay, true)

  const earlyEnd = { firstAt: start, lastAt: start + 20 * 60 * MIN }
  const info = partialDayInfo(day, earlyEnd, start + 24 * 60 * MIN)
  assert.equal(info.partialDay, true)
  assert.equal(info.trailingGapMs, 4 * 60 * MIN)

  // 今天还没过完：末尾缺口不参与判定，否则「今天」永远显示部分数据
  assert.equal(partialDayInfo(day, earlyEnd, start + 21 * 60 * MIN).partialDay, false)
})

test('部分数据：缺 firstAt/lastAt 时保守地算部分数据', () => {
  assert.equal(partialDayInfo('2026-11-28', {}, D0).partialDay, true)
  assert.equal(partialDayInfo('not-a-day', {}, D0).partialDay, true)
})
