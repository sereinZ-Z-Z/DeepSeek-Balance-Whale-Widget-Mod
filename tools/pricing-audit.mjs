#!/usr/bin/env node
// 价目表 / 峰谷规则 / 法定节假日 的审计。
//
// 为什么需要它：这三样东西错了**都不会报错**。官方调价后插件会继续按旧价算「今日已用」和每轮消耗，
// 界面一切正常、数字是错的；春节没补日期，那 9 天会按高峰价计费（贵一倍），用户只会觉得"这个月怎么贵了"。
// 上一版把「2026-09-19 复核」写死在注释里，还承诺过一个 `_peak-holiday-check.mjs` —— 那个文件从未存在，
// 等于没有任何机制在提醒。本脚本就是那个机制，检查四件事：
//
//   ① 价目数字 = 基线（EXPECTED_PRICES）。不等就报错，逼你"改价的同时改核对日期"。
//   ② 高峰价 = 空闲 × 2，且 PEAK_HOURS 与官方一致（9-12、14-18）。
//   ③ 法定节假日表覆盖「今年」与「明年」，且与官方摘要（OFFICIAL_HOLIDAYS）逐段对齐 ——
//      按"起始日 + 连续天数"校验，手误把 2/13 写成 2/12 会立刻红。
//   ④ 调休上班日全部落在周末（本插件按"周末一律谷价"实现，若哪天调休落在工作日，规则就要改）。
//
// 退出码：有硬错误 → 1；只有提醒 → 0（加 --strict 则提醒也算失败）。
//
// 用法：
//   node tools/pricing-audit.mjs            # 人看
//   node tools/pricing-audit.mjs --strict   # CI 用（超期也失败）
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOST_SRC = path.join(HERE, '..', 'lib', 'index.js')

// ===== 基线：人工维护，改动前必须先去官方页核对 =====
// 来源 https://api-docs.deepseek.com/zh-cn/quick_start/pricing
// 单位：元 / 百万 tokens，[空闲, 高峰]
export const EXPECTED_PRICES = {
  flash: { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] },
  pro: { hit: [0.15, 0.3], miss: [4.5, 9.0], out: [13.5, 27.0] },
}
export const EXPECTED_PEAK_HOURS = [[9, 12], [14, 18]]

// 官方放假安排摘要：[假期名, 首日, 连续天数]。只记"首日 + 天数"，逐日列表由它推导校验。
// 2026：国办发明电〔2025〕7 号；2027：国办 2026-11-05 发布。
export const OFFICIAL_HOLIDAYS = {
  2026: [
    ['元旦', '2026-01-01', 3], ['春节', '2026-02-15', 9], ['清明', '2026-04-04', 3],
    ['劳动节', '2026-05-01', 5], ['端午', '2026-06-19', 3], ['中秋', '2026-09-25', 3],
    ['国庆', '2026-10-01', 7],
  ],
  2027: [
    ['元旦', '2027-01-01', 3], ['春节', '2027-02-05', 9], ['清明', '2027-04-03', 3],
    ['劳动节', '2027-05-01', 5], ['端午', '2027-06-09', 1], ['中秋', '2027-09-15', 1],
    ['国庆', '2027-10-01', 7],
  ],
}
// 调休上班日（周末补班）。必须全部是周六/周日，否则本插件的"周末=谷价"规则会算错。
export const MAKEUP_WORKDAYS = {
  2026: ['2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10'],
  2027: ['2027-01-31', '2027-02-14', '2027-05-08', '2027-09-26', '2027-10-09'],
}

// ===== 从宿主源码里取值（不 import：import 会启动整个插件，需要 ctx）=====
export function parsePricingSource(src) {
  const num = (s) => Number(s.trim())
  const arr = (s) => s.split(',').map(num)
  const grab = (re, what) => {
    const m = src.match(re)
    if (!m) throw new Error('源码里找不到 ' + what + '（变量被改名或删掉了？审计需要它）')
    return m
  }
  const base = grab(/const BASE_PRICE = \{ hit: \[([^\]]+)\], miss: \[([^\]]+)\], out: \[([^\]]+)\] \}/, 'BASE_PRICE')
  const pro = grab(/const PRO_PRICE = \{ hit: \[([^\]]+)\], miss: \[([^\]]+)\], out: \[([^\]]+)\] \}/, 'PRO_PRICE')
  const peak = grab(/const PEAK_HOURS = \[([\s\S]*?)\n\]/, 'PEAK_HOURS')
  const hol = grab(/const HOLIDAY_VALLEY = \{([\s\S]*?)\n\}/, 'HOLIDAY_VALLEY')
  const checked = grab(/const PRICE_TABLE_CHECKED_AT = '([\d-]+)'/, 'PRICE_TABLE_CHECKED_AT')
  const stale = grab(/const PRICE_TABLE_STALE_DAYS = (\d+)/, 'PRICE_TABLE_STALE_DAYS')

  return {
    prices: {
      flash: { hit: arr(base[1]), miss: arr(base[2]), out: arr(base[3]) },
      pro: { hit: arr(pro[1]), miss: arr(pro[2]), out: arr(pro[3]) },
    },
    peakHours: [...peak[1].matchAll(/\[\s*(\d+)\s*,\s*(\d+)\s*\]/g)].map((m) => [num(m[1]), num(m[2])]),
    holidays: [...hol[1].matchAll(/'(\d{4}-\d{2}-\d{2})'/g)].map((m) => m[1]),
    checkedAt: checked[1],
    staleDays: num(stale[1]),
  }
}

// ===== 校验 =====
const DAY = 86400000
const bjMidnight = (d) => Date.parse(d + 'T00:00:00+08:00')
const isWeekend = (d) => {
  const dow = new Date(bjMidnight(d) + 8 * 3600000).getUTCDay()
  return dow === 0 || dow === 6
}

export function auditPricing({ src, now = Date.now(), strict = false } = {}) {
  const errors = []
  const warnings = []
  const info = []
  let p
  try {
    p = parsePricingSource(src != null ? src : fs.readFileSync(HOST_SRC, 'utf8'))
  } catch (err) {
    return { errors: ['解析失败：' + err.message], warnings, info, ok: false }
  }

  // ① 价目数字 = 基线
  for (const model of ['flash', 'pro']) {
    for (const kind of ['hit', 'miss', 'out']) {
      const got = p.prices[model][kind]
      const want = EXPECTED_PRICES[model][kind]
      if (got.length !== 2) {
        errors.push(model + '.' + kind + ' 应有 2 个价格（空闲, 高峰），实际 ' + got.length + ' 个')
        continue
      }
      if (got[0] !== want[0] || got[1] !== want[1]) {
        errors.push(
          model + '.' + kind + ' 与基线不一致：源码 [' + got.join(', ') + '] vs 基线 [' + want.join(', ') + ']' +
          ' —— 若官方确实调价，请同时改 tools/pricing-audit.mjs 的 EXPECTED_PRICES 和 lib/index.js 的 PRICE_TABLE_CHECKED_AT'
        )
      }
      // ② 高峰 = 空闲 × 2
      if (Math.abs(got[1] - got[0] * 2) > 1e-9) {
        errors.push(model + '.' + kind + ' 高峰价不等于空闲价的两倍：[' + got.join(', ') + ']')
      }
    }
  }
  info.push('价目：flash 命中 ' + p.prices.flash.hit.join('/') + ' · 未命中 ' + p.prices.flash.miss.join('/') +
    ' · 输出 ' + p.prices.flash.out.join('/') + '（元/百万 tokens，空闲/高峰）')
  info.push('　　　pro   命中 ' + p.prices.pro.hit.join('/') + ' · 未命中 ' + p.prices.pro.miss.join('/') +
    ' · 输出 ' + p.prices.pro.out.join('/'))

  // ② PEAK_HOURS
  if (JSON.stringify(p.peakHours) !== JSON.stringify(EXPECTED_PEAK_HOURS)) {
    errors.push('PEAK_HOURS 与官方不一致：源码 ' + JSON.stringify(p.peakHours) +
      ' vs 官方 ' + JSON.stringify(EXPECTED_PEAK_HOURS) + '（北京时间周一至周五 9:00-12:00、14:00-18:00）')
  } else {
    info.push('高峰时段：北京时间周一至周五 ' + p.peakHours.map(([s, e]) => s + ':00-' + e + ':00').join('、'))
  }

  // ③ 节假日表
  const set = new Set(p.holidays)
  if (set.size !== p.holidays.length) {
    const dup = p.holidays.filter((d, i) => p.holidays.indexOf(d) !== i)
    errors.push('法定节假日表有重复日期：' + [...new Set(dup)].join('、'))
  }
  for (const d of p.holidays) {
    const t = bjMidnight(d)
    if (!Number.isFinite(t)) { errors.push('法定节假日表有非法日期：' + d); continue }
    // 工作日放假是允许的（法定节假日），但节假日落在周末是冗余项，提示即可
  }
  const thisYear = String(new Date(now + 8 * 3600000).getUTCFullYear())
  const nextYear = String(Number(thisYear) + 1)
  const month = new Date(now + 8 * 3600000).getUTCMonth() + 1 // 1-12
  const yearsInTable = [...new Set(p.holidays.map((d) => d.slice(0, 4)))].sort()

  for (const y of yearsInTable) {
    const official = OFFICIAL_HOLIDAYS[y]
    if (!official) {
      warnings.push('节假日表里有 ' + y + ' 年的日期，但基线 OFFICIAL_HOLIDAYS 没有该年，无法校验')
      continue
    }
    const expectedDays = []
    for (const [name, first, count] of official) {
      for (let i = 0; i < count; i++) expectedDays.push(new Date(bjMidnight(first) + i * DAY + 8 * 3600000).toISOString().slice(0, 10))
      // 逐日连续性：首日起连续 count 天都要在表里
      for (let i = 0; i < count; i++) {
        const d = new Date(bjMidnight(first) + i * DAY + 8 * 3600000).toISOString().slice(0, 10)
        if (!set.has(d)) errors.push(y + ' 年' + name + '缺 ' + d + '（官方放假 ' + first + ' 起 ' + count + ' 天）')
      }
    }
    const gotYear = p.holidays.filter((d) => d.startsWith(y))
    const extra = gotYear.filter((d) => expectedDays.indexOf(d) === -1)
    if (extra.length) errors.push(y + ' 年多标了非放假日：' + extra.join('、') + '（会导致这些天被按谷价计费，少算钱）')
  }

  // 覆盖今年 + 明年（11 月后必须覆盖明年，因为国办通常 11 月发布）
  for (const y of [thisYear, nextYear]) {
    if (yearsInTable.indexOf(y) === -1) {
      const msg = '法定节假日表未覆盖 ' + y + ' 年'
      if (y === nextYear && month < 11) warnings.push(msg + '（次年安排通常 11 月发布，届时补齐即可）')
      else errors.push(msg + ' —— 该年节假日会被按高峰价计费（贵一倍）。国务院发布安排后请补进 HOLIDAY_VALLEY 与 OFFICIAL_HOLIDAYS')
    }
  }
  info.push('节假日：覆盖 ' + yearsInTable.join('、') + '，共 ' + p.holidays.length + ' 天')

  // ④ 调休上班日必须落在周末
  for (const y of Object.keys(MAKEUP_WORKDAYS)) {
    for (const d of MAKEUP_WORKDAYS[y]) {
      if (!isWeekend(d)) errors.push('调休上班日 ' + d + ' 不是周末 —— 本插件按"周末一律谷价"实现，这一天会被算成谷价，需要改规则')
      if (set.has(d)) errors.push('调休上班日 ' + d + ' 同时出现在放假日列表里，自相矛盾')
    }
  }

  // ⑤ 核对日期是否超期
  const age = Math.floor((Date.parse(new Date(now + 8 * 3600000).toISOString().slice(0, 10) + 'T00:00:00+08:00') - bjMidnight(p.checkedAt)) / DAY)
  if (!Number.isFinite(age)) errors.push('PRICE_TABLE_CHECKED_AT 不是合法日期：' + p.checkedAt)
  else if (age < 0) warnings.push('PRICE_TABLE_CHECKED_AT 在未来（' + p.checkedAt + '），核对日期不应晚于今天')
  else if (age > p.staleDays) {
    const msg = '价目表已 ' + age + ' 天未核对（阈值 ' + p.staleDays + ' 天）：官方可能已调价，请打开 ' + 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing 对照后再改 PRICE_TABLE_CHECKED_AT'
    if (strict) errors.push(msg)
    else warnings.push(msg)
  } else {
    info.push('核对：' + p.checkedAt + '（距今 ' + age + ' 天，阈值 ' + p.staleDays + ' 天）')
  }

  return { errors, warnings, info, ok: errors.length === 0 }
}

// ===== CLI =====
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const strict = process.argv.includes('--strict')
  const r = auditPricing({ strict })
  console.log('价目表审计 · lib/index.js')
  console.log('─'.repeat(60))
  for (const line of r.info) console.log('  ' + line)
  for (const w of r.warnings) console.log('  ⚠  ' + w)
  for (const e of r.errors) console.log('  ✗  ' + e)
  console.log('─'.repeat(60))
  console.log(r.ok ? (r.warnings.length ? '结论：通过（' + r.warnings.length + ' 条提醒）' : '结论：全部通过') : '结论：' + r.errors.length + ' 项不通过')
  process.exit(r.ok ? 0 : 1)
}
