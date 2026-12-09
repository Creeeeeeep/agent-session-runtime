// 脱敏自检：扫描仓库内所有文本文件，命中即非零退出。
//
// 原则：脚本本身也是被扫描对象，所以不能含真实姓名/本机用户名，也不能跳过自己。
// 具体人名、号段等「只在本机存在、不宜进仓库」的词，放在仓库根目录的
// .sensitive-extra.json（已 gitignore），脚本运行时若存在则一并扫描。
//
// 用法：node scripts/check-sensitive.mjs [--selftest]
import { readdirSync, readFileSync, statSync, existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, extname } from 'node:path';

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const textExts = new Set(['.js', '.mjs', '.cjs', '.py', '.md', '.json', '.txt', '.yml', '.yaml', '.html', '.css']);

// 敏感词由片段拼出，源码里不出现完整词，避免脚本自己被自己的规则命中。
const secretWords = [
  ['SESS', 'DATA'].join(''),
  ['agent', 'Token'].join(''),
  ['console', 'Token'].join(''),
  ['x-agent', '-token'].join(''),
];

const rules = [
  ['邮箱', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/],
  ['手机号', /\b1[3-9]\d{9}\b/],
  ['QQ/长号段', /\b[1-9]\d{9}\b/],
  ['微信号', /\bwxid_[A-Za-z0-9_-]{6,}\b/],
  ['学号/证件号', /\b(?:19|20)\d{8}\b|\b\d{17}[\dXx]\b/],
  ['密钥', /\bsk-[A-Za-z0-9]{16,}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['绝对路径(Win)', /\b[A-Za-z]:[\\/][^\s"'<>|]+/],
  ['绝对路径(Unix)', /(?:^|[\s"'(=:])[\\/](?:Users|home|root|opt|var|tmp|mnt|Volumes)[\\/][^\s"'<>|]+/],
  ['内网地址', /\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/],
  ['本机端口', /\blocalhost:\d{2,5}\b|\b127\.0\.0\.1:\d{2,5}\b/],
  ['记忆条目 id', /\bchar-[a-z0-9]{8}\b|\bs_t\d{3}_\d{2}\b|\bs_0\d{4}\b/],
];

const extraFile = join(root, '.sensitive-extra.json');
const extra = existsSync(extraFile) ? JSON.parse(readFileSync(extraFile, 'utf8')) : [];

const SELFTEST = process.argv.includes('--selftest');
const SELFTEST_FILE = join(root, '_selftest_probe.txt');
if (SELFTEST) {
  // 样例用片段拼出，避免脚本自己命中自己的规则
  const samples = ['D:' + '/' + 'tmp/x', 'C:' + String.fromCharCode(92) + 'Users/probe', '/' + 'home/probe/x', 'data/memory/x.json'];
  writeFileSync(SELFTEST_FILE, samples.join('\n') + '\n');
}

const hits = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (['.git', 'node_modules', '__pycache__', 'data'].includes(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) { walk(p); continue; }
    if (!textExts.has(extname(name)) && name !== '.gitignore') continue;
    const lines = readFileSync(p, 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const [label, re] of rules) {
        const m = line.match(re);
        if (!m) continue;
        // 合成样例放行：保留域名邮箱、文档惯用假号码、脱敏规则自测用的假证件号
        if (label === '邮箱' && /@example\.(com|org)$/i.test(m[0])) continue;
        if (label === '手机号' && m[0] === '13800138000') continue;
        if (label === '学号/证件号' && m[0] === '11010519491231002X') continue;
        hits.push({ file: p.replace(root, ''), line: i + 1, label, sample: m[0].slice(0, 32) });
      }
      for (const word of secretWords) {
        if (line.includes(word)) hits.push({ file: p.replace(root, ''), line: i + 1, label: '会话令牌', sample: word });
      }
      for (const word of extra) {
        if (word && line.includes(word)) hits.push({ file: p.replace(root, ''), line: i + 1, label: '本机补充词', sample: String(word).slice(0, 16) });
      }
    });
  }
}
walk(root);

if (SELFTEST) {
  const probe = hits.filter((h) => h.file.includes('_selftest_probe.txt'));
  unlinkSync(SELFTEST_FILE);
  const win = probe.filter((h) => h.label === '绝对路径(Win)').length;
  const unix = probe.filter((h) => h.label === '绝对路径(Unix)').length;
  if (win >= 2 && unix >= 1) {
    console.log(`selftest ok：临时样例命中 ${probe.length} 条（Win ${win} / Unix ${unix}），样例已删除`);
    process.exit(0);
  }
  console.error(`selftest FAIL：Win ${win} / Unix ${unix}，样例已删除，请检查规则`);
  process.exit(2);
}

if (hits.length === 0) {
  console.log(`check-sensitive: 0 命中（扫描文件含脚本自身；补充词 ${extra.length} 条）`);
  process.exit(0);
}
console.error(`check-sensitive: ${hits.length} 处命中`);
for (const h of hits) console.error(`${h.file}:${h.line} [${h.label}] ${h.sample}`);
process.exit(1);
