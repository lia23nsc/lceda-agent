/* 构建 ui/report.html：内联 CSS / JS / window.__WISH__ 数据（零外链） */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(here, '..');
const repo = path.resolve(uiDir, '..');

const css = fs.readFileSync(path.join(here, 'app.css'), 'utf8');
const js = fs.readFileSync(path.join(here, 'app.js'), 'utf8');
const tpl = fs.readFileSync(path.join(here, 'shell.html'), 'utf8');
const dataRaw = fs.readFileSync(path.join(repo, 'examples', 'report-data', 'demo.json'), 'utf8');

const data = JSON.parse(dataRaw); // 先验证是合法 JSON
const inlineData = dataRaw.trim().replace(/<\/script/gi, '<\\/script');

for (const [name, body] of [['css', css], ['js', js], ['data', inlineData]]) {
  if (/<\/script/i.test(body)) throw new Error(`${name} 含有 </script，需转义`);
  if (/https?:\/\//.test(body)) throw new Error(`${name} 含有 http(s) 外链`);
}

const out = tpl
  .replace('/*__DATA__*/', () => inlineData)
  .replace('/*__CSS__*/', () => css)
  .replace('/*__JS__*/', () => js);

if (out.includes('/*__')) throw new Error('占位符未全部替换');

fs.writeFileSync(path.join(uiDir, 'report.html'), out, 'utf8');
console.log(`built ui/report.html  ${(Buffer.byteLength(out) / 1024).toFixed(1)} KB`);
console.log(`  keys: ${Object.keys(data).join(', ')}`);
