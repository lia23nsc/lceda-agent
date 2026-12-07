/**
 * 统一历史查看：把三套记录合并展示。
 *
 * 项目里有三种历史，分散在不同地方，查一次要跑三个命令：
 *  · **Git** —— 代码改了什么（`git log`）
 *  · **Transcript** —— agent 每一步决策（`projects/x/transcripts/*.jsonl`）
 *  · **Snapshot** —— 工程状态节点（`.wish/snapshots`）
 *
 * 这个脚本把它们合到一起，回答"某一步到底发生了什么"。
 *
 *   node scripts/history.ts                 # 代码提交历史（默认，含文件统计）
 *   node scripts/history.ts --agent         # agent 运行历史
 *   node scripts/history.ts --agent <dir>   # 指定工程的 agent 历史
 *   node scripts/history.ts --all           # 三者都列
 *   node scripts/history.ts --commit <sha>  # 看某次提交的完整改动
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { TranscriptStore } from '../src/agent/transcript.ts';

const args = process.argv.slice(2);
const has = (f: string): boolean => args.includes(f);
const valOf = (f: string): string | undefined => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : undefined;
};

function git(a: string[]): string {
  try {
    return execFileSync('git', a, { encoding: 'utf-8' }).trim();
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// 代码历史
// ---------------------------------------------------------------------------

function showCode(limit = 30): void {
  const raw = git(['log', `-${limit}`, '--pretty=format:%h|%ad|%s', '--date=format:%m-%d %H:%M']);
  if (!raw) {
    console.log('（还没有 git 历史）');
    return;
  }
  console.log('代码历史（git）\n');
  const lines = raw.split('\n');
  for (const line of lines) {
    const [sha, date, ...rest] = line.split('|');
    const subject = rest.join('|');
    // 该提交改了哪些文件
    const files = git(['show', '--stat', '--pretty=format:', sha!])
      .split('\n')
      .filter((l) => l.includes('|'))
      .map((l) => l.split('|')[0]!.trim())
      .filter(Boolean);
    const fileTag = files.length > 0 ? `  └ ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` …+${files.length - 3}` : ''}` : '';
    console.log(`  ${sha}  ${date}  ${subject}`);
    if (fileTag) console.log(`         ${fileTag.trim()}`);
  }
  const ahead = Number(git(['rev-list', '--count', 'origin/main..HEAD']) || 0);
  if (ahead > 0) console.log(`\n  ⚠ 本地领先远端 ${ahead} 个提交（未推送）`);
}

// ---------------------------------------------------------------------------
// agent 历史
// ---------------------------------------------------------------------------

function findTranscriptDirs(): string[] {
  const out: string[] = [];
  const projectsDir = 'projects';
  if (!existsSync(projectsDir)) return out;
  for (const name of readdirSync(projectsDir)) {
    const d = join(projectsDir, name, 'transcripts');
    if (existsSync(d)) out.push(join(projectsDir, name));
  }
  return out;
}

function showAgent(onlyDir?: string): void {
  const dirs = onlyDir ? [onlyDir] : findTranscriptDirs();
  if (dirs.length === 0) {
    console.log('（还没有 agent 运行历史）');
    return;
  }
  console.log('agent 运行历史（transcripts）\n');
  let total = 0;
  for (const dir of dirs) {
    const list = TranscriptStore.list(dir);
    if (list.length === 0) continue;
    console.log(`  ${dir}（${list.length} 次）`);
    for (const t of list) {
      total += t.steps;
      const status = t.ok === undefined ? '· 未结束' : t.ok ? '✔' : '✘';
      const when = t.startedAt ? new Date(t.startedAt).toLocaleString('zh-CN') : '?';
      console.log(`    ${status} ${String(t.steps).padStart(2)} 步  ${when}`);
      if (t.goal) console.log(`       ${t.goal.slice(0, 70).replace(/\n/g, ' ')}`);
    }
    console.log('');
  }
  console.log(`  合计 ${total} 步工具调用`);
}

// ---------------------------------------------------------------------------
// 单次提交详情
// ---------------------------------------------------------------------------

function showCommit(sha: string): void {
  const stat = git(['show', '--stat', '--pretty=format:%h %s%n%n%ad', '--date=format:%Y-%m-%d %H:%M', sha]);
  if (!stat) {
    console.log(`找不到提交 ${sha}`);
    return;
  }
  console.log(stat);
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function main(): void {
  const commitArg = valOf('--commit');
  if (commitArg) {
    showCommit(commitArg);
    return;
  }

  const showCodeHist = has('--all') || (!has('--agent') && !has('--snapshots'));
  const showAgentHist = has('--all') || has('--agent');

  if (showCodeHist) showCode(30);
  if (showCodeHist && showAgentHist) console.log('\n' + '─'.repeat(60) + '\n');
  if (showAgentHist) showAgent(valOf('--agent'));

  if (has('--all')) {
    console.log('\n' + '─'.repeat(60) + '\n');
    console.log('工程快照（.wish/snapshots）\n');
    const dirs = findTranscriptDirs();
    let found = false;
    for (const dir of dirs) {
      const snapDir = join(dir, '.wish', 'snapshots');
      if (existsSync(snapDir)) {
        const n = readdirSync(snapDir).length;
        if (n > 0) {
          console.log(`  ${dir}: ${n} 个`);
          found = true;
        }
      }
    }
    if (!found) console.log('  （无）');
  }
}

main();