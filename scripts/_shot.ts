import { writeFileSync, mkdirSync } from 'node:fs';
import { invoke } from '../src/lceda/cli.ts';

const CLI = 'E:/lcEDA/lceda-pro/lceda-pro.exe';
const SID = '47eec4e7-2ae5-4b46-b535-d8d465a52838';
const NAME = process.argv[2] ?? 'Schematic2';
const OUT = process.argv[3] ?? 'ui/shots/schematic.png';

const code = `
function toB64(b) {
  return new Promise((res) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result).split(',')[1] || '');
    fr.readAsDataURL(b);
  });
}
const f = await eda.sch_ManufactureData.getPngFile(${JSON.stringify(NAME)}, { width: 1600 });
if (!f) return { err: 'no file' };
return { name: f.name, size: f.size, b64: await toB64(f) };
`;

const r = await invoke<{ name?: string; size?: number; b64?: string; err?: string }>(SID, code, { cliPath: CLI });
if (!r.ok) { console.error('✘', JSON.stringify(r).slice(0, 300)); process.exit(1); }
const v = r.value as { name?: string; size?: number; b64?: string; err?: string };
if (!v?.b64) { console.error('✘ 无数据', JSON.stringify(v).slice(0, 200)); process.exit(1); }
mkdirSync('ui/shots', { recursive: true });
writeFileSync(OUT, Buffer.from(v.b64, 'base64'));
console.log('✔ 已保存', OUT, (v.size ?? 0), 'bytes');
