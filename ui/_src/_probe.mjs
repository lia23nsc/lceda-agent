import { spawn } from 'node:child_process';
import path from 'node:path';
const uiDir = path.resolve('ui');
const fileUrl = 'file:///' + path.join(uiDir, 'report.html').replace(/\\/g, '/').replace(/ /g, '%20');
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9335;
const dir = path.join(uiDir, '_shots', '.e2e');
const proc = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=' + PORT, '--user-data-dir=' + dir, '--window-size=1440,1200', fileUrl
], { stdio: ['ignore', 'pipe', 'pipe'] });
proc.stderr.on('data', (d) => process.stderr.write('[stderr] ' + String(d).slice(0, 300)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(3500);
const j = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
console.log('total targets', j.length);
j.forEach((t, i) => console.log(i, t.type, '|', t.url.slice(0, 90), '| ws', !!t.webSocketDebuggerUrl, '|', t.title.slice(0, 40)));
proc.kill();
process.exit(0);