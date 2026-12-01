// 价目表审计的自检（对应 tools/pricing-audit.mjs）。
//
// 分两半：
//   ① 真实源码现在必须全绿；
//   ② 拿故意写坏的样本，逐项证明它**真的会红** —— 防的是「门禁腐烂」：
//      脚本哪天被改得只会放行，或者误判到把合法代码判死，这里会立刻暴露。
//
// 所有样本都是对真实源码做字符串替换得到的，不另写一份假数据 —— 假数据测不出真实格式变化。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { auditPricing, MAKEUP_WORKDAYS } from '../tools/pricing-audit.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = fs.readFileSync(path.join(HERE, '..', 'lib', 'index.js'), 'utf8')
// 固定在 2026-12-02 跑，避免用例随真实日期漂移（12 月是"必须已覆盖次年"的时点）
const NOW = Date.parse('2026-12-02T00:00:00+08:00')

const audit = (src, opts = {}) => auditPricing({ src, now: NOW, ...opts })
const hasError = (r, re) => r.errors.some((e) => re.test(e))

test('真实源码：价目表 / 峰谷 / 节假日审计全绿', () => {
  const r = audit(SRC)
  assert.deepEqual(r.errors, [], '不应有任何硬错误')
  assert.deepEqual(r.warnings, [], '不应有任何提醒（2027 已补齐、核对日期是当季）')
})

test('能抓住「改了价格但没改基线」', () => {
  const r = audit(SRC.replace(
    'const BASE_PRICE = { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] }',
    'const BASE_PRICE = { hit: [0.02, 0.04], miss: [1.5, 3], out: [4, 8] }'
  ))
  assert.ok(hasError(r, /flash\.miss 与基线不一致/), '应报价格与基线不一致：' + JSON.stringify(r.errors))
  assert.ok(hasError(r, /EXPECTED_PRICES/), '报错要指出该同时改哪里')
})

test('能抓住「高峰价不等于空闲价两倍」', () => {
  const r = audit(SRC.replace(
    'const PRO_PRICE = { hit: [0.15, 0.3], miss: [4.5, 9.0], out: [13.5, 27.0] }',
    'const PRO_PRICE = { hit: [0.15, 0.3], miss: [4.5, 9.0], out: [13.5, 20.0] }'
  ))
  assert.ok(hasError(r, /pro\.out 高峰价不等于空闲价的两倍/))
})

test('能抓住「高峰时段被改动」', () => {
  const r = audit(SRC.replace('  [9, 12],\n  [14, 18],', '  [9, 13],\n  [14, 18],'))
  assert.ok(hasError(r, /PEAK_HOURS 与官方不一致/))
})

test('能抓住「次年节假日整年缺失」（12 月时点，应当硬失败）', () => {
  const stripped = SRC.replace(/^\s*'2027-\d\d-\d\d': 1,.*$/gm, '')
  assert.notEqual(stripped, SRC, '样本替换应生效')
  const r = audit(stripped)
  assert.ok(hasError(r, /未覆盖 2027 年/), '12 月还缺次年安排必须报错：' + JSON.stringify(r.errors))
})

test('能抓住「春节少标了一天」', () => {
  const r = audit(SRC.replace("'2027-02-13': 1,", ''))
  assert.ok(hasError(r, /2027 年春节缺 2027-02-13/))
})

test('能抓住「多标了一个非放假日」', () => {
  const r = audit(SRC.replace("'2027-06-09': 1,", "'2027-06-09': 1, '2027-06-10': 1,"))
  assert.ok(hasError(r, /多标了非放假日：2027-06-10/))
})

test('能抓住「核对日期超期」：默认只提醒，--strict 才算失败', () => {
  const old = SRC.replace("const PRICE_TABLE_CHECKED_AT = '2026-12-02'", "const PRICE_TABLE_CHECKED_AT = '2025-01-01'")
  const loose = audit(old)
  assert.equal(loose.errors.length, 0, '非 strict 下超期不应中断 CI')
  assert.ok(loose.warnings.some((w) => /未核对/.test(w)), '但要给出提醒')

  const strict = audit(old, { strict: true })
  assert.ok(hasError(strict, /未核对/), '--strict 下必须失败')
})

test('能抓住「调休上班日落在工作日」（规则前提被破坏）', () => {
  const original = MAKEUP_WORKDAYS[2026]
  try {
    MAKEUP_WORKDAYS[2026] = [...original, '2026-03-04'] // 周三
    const r = audit(SRC)
    assert.ok(hasError(r, /2026-03-04 不是周末/), '调休落在工作日要报错，否则那天会被算成谷价')
  } finally {
    MAKEUP_WORKDAYS[2026] = original
  }
})

test('源码结构变动（变量被改名）要报「解析失败」而不是静默放行', () => {
  const r = audit(SRC.replace('const BASE_PRICE =', 'const BASE_PRICE_RENAMED ='))
  assert.equal(r.ok, false)
  assert.ok(r.errors[0].includes('解析失败'))
})
