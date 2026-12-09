import fs from 'node:fs'
const src = process.env.PTC_PRESET
if (!src) throw new Error('set PTC_PRESET to the dsh-deep-ptc-mode preset.json path (see README)')
const preset = JSON.parse(fs.readFileSync(src, 'utf8'))
const suffix = preset.plugins[0].config.suffix
const lines = suffix.split('\n')
const idx = [2, 9, 37]
const verbatim = idx.map((i) => ({ line: i + 1, text: lines[i] }))
const adapted = verbatim.map((v) => ({ ...v, injected: v.text.replaceAll('run_code', '每次工具动作') }))
const header = '## 汇报纪律（本 profile 常驻，来自 dsh-deep-ptc-mode@1.6.1 的 persona 后缀）'
const body = adapted.map((v) => v.injected).join('\n')
const text = `${header}\n\n${body}\n`
const meta = { source: '<profile>/node_modules/dsh-deep-ptc-mode/lib/preset.json', package: 'dsh-deep-ptc-mode@1.6.1', sourceLines: idx.map((i) => i + 1), injectedChars: text.length }
const out = `// 生成自 dsh-deep-ptc-mode@1.6.1/lib/preset.json（persona suffix 第 ${meta.sourceLines.join('/')} 行）；不要手改，改 gen.mjs 后重跑。\nexport const DISCIPLINE_TEXT = ${JSON.stringify(text)}\nexport const DISCIPLINE_META = ${JSON.stringify(meta, null, 2)}\nexport const DISCIPLINE_VERBATIM = ${JSON.stringify(verbatim, null, 2)}\n`
fs.writeFileSync('src/discipline.mjs', out)
console.log('wrote src/discipline.mjs chars=' + text.length)
console.log('--- verbatim ---')
for (const v of verbatim) console.log(`L${v.line}: ${v.text}`)
