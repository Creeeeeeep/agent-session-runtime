// CI 诊断：临时把测试输出末尾带上 GitHub workflow 注解，便于在 Actions 页面直接看到失败原因。
// 仅在整个测试文件失败（退出码非 0）时输出；成功后不产生任何噪声。
const buffer = [];
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, encoding, callback) => {
  try {
    buffer.push(String(chunk));
    if (buffer.length > 2000) buffer.shift();
  } catch {
    // 忽略：诊断代码不能影响测试本身
  }
  return write(chunk, encoding, callback);
};

process.on('exit', (code) => {
  if (code === 0) return;
  const lines = buffer
    .join('')
    .split(String.fromCharCode(10))
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const interesting = lines.filter((line) => /not ok|error:|expected:|actual:|Error|ERR_|EPERM|EACCES|ENOENT/.test(line));
  const tail = (interesting.length > 0 ? interesting : lines).slice(-10).join(' | ');
  process.stderr.write(
    '::error title=Plugin test failed::' +
      JSON.stringify({ platform: process.platform, node: process.version }) +
      ' :: ' +
      tail.slice(0, 900) +
      String.fromCharCode(10)
  );
});
