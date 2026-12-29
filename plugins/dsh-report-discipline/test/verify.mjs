import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply, readConfig, SECTION_NAME, DEFAULTS } from '../src/index.mjs'
import { DISCIPLINE_META, DISCIPLINE_TEXT } from '../src/discipline.mjs'

const OUT = join(tmpdir(), 'report-discipline-verify')
fs.mkdirSync(OUT, { recursive: true })
const BASELINE = '# base system prompt（模拟现有会话）\n你是某个工程队的成员。\n'
let passed = 0
const ok = (name) => { passed += 1; console.log('PASS', name) }

function fakeCtx(sections) {
  return {
    logger: { info: () => {}, warn: () => {} },
    systemPrompt: { section: (s) => { sections.push(s) } },
  }
}
const compose = (sections) => [BASELINE, ...sections.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((s) => s.text)].join('\n')

// 1) 开启：恰好一段，文本逐字等于 discipline 常量
{
  const sections = []
  apply(fakeCtx(sections), { enabled: true })
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, SECTION_NAME)
  assert.equal(sections[0].interpolate, false)
  assert.equal(sections[0].text, DISCIPLINE_TEXT)
  ok('enabled 时注册 1 段且文本逐字一致')
}

// 2) 关闭：一段都不加，拼出的 prompt 与基线逐字节相同
{
  const sections = []
  apply(fakeCtx(sections), { enabled: false })
  const prompt = compose(sections)
  assert.equal(sections.length, 0)
  assert.equal(Buffer.compare(Buffer.from(prompt), Buffer.from(BASELINE)), 0)
  ok('disabled 时零注册、prompt 与基线逐字节相同')
  fs.writeFileSync(`${OUT}/prompt-off.txt`, prompt)
}

// 3) 环境变量优先于 config
{
  const sections = []
  const prev = process.env.REPORT_DISCIPLINE
  process.env.REPORT_DISCIPLINE = '0'
  apply(fakeCtx(sections), { enabled: true })
  if (prev === undefined) delete process.env.REPORT_DISCIPLINE; else process.env.REPORT_DISCIPLINE = prev
  assert.equal(sections.length, 0)
  assert.equal(readConfig({ enabled: true }, { REPORT_DISCIPLINE: '0' }).enabled, false)
  ok('REPORT_DISCIPLINE=0 覆盖 config enabled=true')
}

// 4) 开启后 prompt = 基线 + 恰好这段；增量等于 DISCIPLINE_TEXT.length + 1
{
  const sections = []
  apply(fakeCtx(sections), {})
  const prompt = compose(sections)
  assert.equal(prompt.startsWith(BASELINE), true)
  assert.equal(prompt.length - BASELINE.length, DISCIPLINE_TEXT.length + 1)
  ok(`开启后增量 ${DISCIPLINE_TEXT.length + 1} 字符（含连接换行）`)
  fs.writeFileSync(`${OUT}/prompt-on.txt`, prompt)
}

// 5) 默认值与元信息
{
  assert.equal(DEFAULTS.enabled, true)
  assert.equal(DISCIPLINE_META.package, 'dsh-deep-ptc-mode@1.6.1')
  assert.deepEqual(DISCIPLINE_META.sourceLines, [3, 10, 38])
  assert.equal(DISCIPLINE_TEXT.includes('run_code'), false)
  ok('默认开启；来源行 3/10/38；注入文本无 run_code 字样')
}

console.log(`\n${passed}/5 PASS · 注入 ${DISCIPLINE_TEXT.length} 字符`)
