/**
 * 一键同步到私有仓库。
 *
 * 用途：每次有实质改动后跑一次，把改动提交并推送到 GitHub 私有仓库。
 * 闭源阶段专用；转开源后这个脚本依然可用。
 *
 *   node scripts/sync.ts "feat: 描述这次改了什么"
 *   node scripts/sync.ts --status           只看状态不提交
 *   node scripts/sync.ts "msg" --only src   只提交指定路径（并行协作时必备）
 *
 * 为什么需要 --only：默认 git add -A 会把**同时在跑的子 agent** 的改动一起扫进来，
 * 提交边界就糊了（实测发生过两次：一次扫进 532 个浏览器 profile，
 * 一次把子 agent 正在写的 ui/ 改动混进三个不相关的提交）。
 *   node scripts/sync.ts --message "..."    等价于第一个参数
 *
 * 设计考虑：
 *  · 提交信息必填 —— 空提交信息会让历史失去价值，所以没给就拒绝执行；
 *  · push 前先 pull --rebase，避免多机改动产生无谓 merge；
 *  · 认证失败时给出明确指引（本机没有凭据助手时最常见）。
 */

import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const onlyIdx = args.indexOf('--only');
const onlyPaths = onlyIdx >= 0
  ? args.slice(onlyIdx + 1).filter((a) => !a.startsWith('--'))
  : [];
const statusOnly = args.includes('--status');
const msgIdx = args.indexOf('--message');
const message = msgIdx >= 0 ? args[msgIdx + 1] : args.find((a) => !a.startsWith('--'));

function git(args2: string[], opts: { inherit?: boolean; quiet?: boolean } = {}): string {
  const out = execFileSync('git', args2, {
    encoding: 'utf-8',
    ...(opts.inherit ? { stdio: 'inherit' as const } : {}),
    env: { ...process.env, GIT_TERMINAL_PROMPT: opts.inherit ? '1' : '0' },
  });
  return typeof out === 'string' ? out : '';
}

function tryGit(args2: string[]): { ok: boolean; out: string } {
  try {
    return { ok: true, out: git(args2) };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, out: (e.stdout ?? '') + (e.stderr ?? '') || (e.message ?? '') };
  }
}

function main(): void {
  // 仓库状态
  const branch = tryGit(['branch', '--show-current']).out.trim() || 'main';
  const remote = tryGit(['remote', 'get-url', 'origin']).out.trim();
  const dirty = tryGit(['status', '--porcelain']).out.trim();

  console.log(`分支: ${branch}`);
  console.log(`远端: ${remote || '（未配置）'}`);
  console.log(`未提交改动: ${dirty ? `${dirty.split('\n').length} 个文件` : '无'}`);

  if (statusOnly) {
    if (dirty) {
      console.log('\n改动文件：');
      for (const line of dirty.split('\n').slice(0, 20)) console.log(`  ${line}`);
    }
    const hasRemoteBranch = tryGit(['rev-parse', '--verify', `origin/${branch}`]).ok;
    if (hasRemoteBranch) {
      const ahead = tryGit(['rev-list', '--count', `origin/${branch}..HEAD`]);
      console.log(`\n领先远端: ${ahead.ok ? ahead.out.trim() : '?'} 个提交`);
    } else {
      console.log('\n远端还没有这个分支（首次推送会创建）');
    }
    return;
  }

  if (!remote) {
    console.error('\n✘ 未配置 origin。先执行：');
    console.error('  git remote add origin https://github.com/<用户>/lceda-agent.git');
    process.exitCode = 1;
    return;
  }

  if (!message) {
    console.error('\n✘ 缺少提交信息。用法：node scripts/sync.ts "feat: 做了什么" [--only 路径...]');
    process.exitCode = 1;
    return;
  }

  if (!dirty) {
    console.log('\n没有需要提交的改动。');
  } else {
    if (onlyPaths.length > 0) {
      // 只暂存指定路径：并行协作时避免把别人的改动扫进来
      git(['add', '--', ...onlyPaths]);
      console.log(`\n只提交指定路径：${onlyPaths.join(', ')}`);
    } else {
      git(['add', '-A']);
    }

    // 暂存之后、提交之前剔除**新增**的临时脚本（`scripts/_xxx`）。
    // 注意：只拦新增（A），删除（D）必须放行——否则清理临时文件的提交永远进不来。
    const tempPattern = /^scripts\/_/;
    const staged = git(['diff', '--cached', '--name-status'])
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split('\t');
        return { status: parts[0] ?? '', path: parts[1] ?? '' };
      })
      .filter((x) => (x.status.startsWith('A') || x.status === '?') && tempPattern.test(x.path));

    if (staged.length > 0 && !process.argv.includes('--force-temp')) {
      console.log('\n⚠ 检测到新增的临时脚本，已从暂存区剔除（加 --force-temp 可强制提交）：');
      for (const f of staged) console.log('   ', f.path);
      tryGit(['reset', '-q', 'HEAD', '--', ...staged.map((x) => x.path)]);
    }

    const commit = tryGit(['commit', '-m', message]);
    if (!commit.ok) {
      console.error(`\n✘ 提交失败：${commit.out.slice(0, 300)}`);
      process.exitCode = 1;
      return;
    }
    console.log(`\n✔ 已提交：${message}${onlyPaths.length > 0 ? `（范围：${onlyPaths.join(', ')}）` : ''}`);
  }

  // 先 rebase 再推，减少无谓 merge
  const pull = tryGit(['pull', '--rebase', 'origin', branch]);
  if (!pull.ok && !/couldn't find remote ref|no tracking information|fatal: couldn't find/i.test(pull.out)) {
    console.log(`⚠ pull --rebase 未成功：${pull.out.slice(0, 200)}`);
  }

  const push = tryGit(['push', '-u', 'origin', branch]);
  if (push.ok) {
    console.log(`✔ 已推送到 ${remote} (${branch})`);
    return;
  }

  // 认证类失败给出可操作指引
  if (/could not read Username|Authentication failed|terminal prompts disabled/i.test(push.out)) {
    console.error('\n✘ 推送需要 GitHub 认证。三选一：');
    console.error('  1) 在你自己终端跑一次（会弹凭据窗口，之后自动保存）：');
    console.error(`       git push -u origin ${branch}`);
    console.error('  2) 用 Token 推送：');
    console.error('       git remote set-url origin https://<用户名>:<TOKEN>@github.com/<用户>/lceda-agent.git');
    console.error('  3) 配 SSH：ssh-keygen -t ed25519，把公钥加到 GitHub，然后改用 git@github.com: 地址');
  } else {
    console.error(`\n✘ 推送失败：${push.out.slice(0, 400)}`);
  }
  process.exitCode = 1;
}

main();