import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * **全量模块加载防线。**
 *
 * 实测踩过 4 次：在工具文件的模板字符串内部（拼给 invoke 的纯 JS 代码）
 * 又写了裸反引号，把模板截断，整个模块加载报 `Expected a semicolon`。
 * 每次都是靠人肉发现——因为测试没 import 那些模块。
 *
 * 这个测试把所有源码模块逐个 import 一遍：
 * 任何一个文件有语法错误，立刻红。
 */

const ROOTS = ['src/tools', 'src/lceda', 'src/agent', 'src/kernel/checker', 'src/lib/shape'];

test('所有工具/EDA/agent 模块都能加载（防止模板字符串被反引号或 TS 语法打断）', async () => {
  const failed: Array<{ file: string; error: string }> = [];
  let checked = 0;

  for (const root of ROOTS) {
    let entries: string[];
    try {
      entries = readdirSync(root).filter((f) => f.endsWith('.ts'));
    } catch {
      continue;
    }
    for (const f of entries) {
      const path = join(root, f);
      try {
        await import(new URL(`../${path}`, import.meta.url).href);
        checked++;
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        // 依赖缺失不算语法问题，跳过（这些不是我们写坏的）
        if (/Cannot find module|ERR_MODULE_NOT_FOUND/.test(msg)) {
          checked++;
          continue;
        }
        failed.push({ file: path, error: msg.slice(0, 200) });
      }
    }
  }

  assert.ok(checked >= 20, `应该检查到至少 20 个模块，实际 ${checked}`);
  assert.deepEqual(
    failed,
    [],
    `以下模块加载失败（多半是模板字符串里混进了反引号或 TS 语法）：\n` +
      failed.map((x) => `  ${x.file}: ${x.error}`).join('\n'),
  );
});

test('模板字符串里的 JS 代码不能带 TS 语法（拼进编辑器的是纯 JS）', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');

  /**
   * 实测踩过 2 次：在拼给 `invoke` 的代码里写了
   *   `const nums: number[] = []`   → 编辑器报 Missing initializer
   *   `const px = nums[k]!`         → 同上
   * 这类错误**模块能正常加载**（它在字符串里），只在运行时炸，
   * 所以「模块加载测试」抓不到。必须按文本扫。
   *
   * 判据：找形如 `const x: 类型` / `as number` / `]!` 这种 TS 专有写法，
   * 且出现在「看起来是模板内 JS」的位置（缩进深、在反引号之间）。
   */
  const TS_SYNTAX = [
    /^\s*(const|let|var)\s+\w+\s*:\s*[A-Za-z_$[]/, // const x: number / const x: string[]
    /\bas\s+(number|string|boolean|unknown|any)\b/, // as number
    /\]!\s*[;,)]/, // nums[k]!  /  arr]!;
    /^\s*(interface|type)\s+[A-Z]\w*\s*[={]/, // interface X { / type X =
  ];

  const failed: string[] = [];
  const dirs = ['src/tools', 'src/lceda'];
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    } catch {
      continue;
    }
    for (const f of entries) {
      const path = join(dir, f);
      const text = readFileSync(path, 'utf-8');
      const lines = text.split('\n');
      // 粗判每行是否在模板字符串内部：数反引号奇偶
      let inTemplate = false;
      for (const [i, line] of lines.entries()) {
        const ticks = (line.match(/`/g) ?? []).length;
        const wasIn = inTemplate;
        if (ticks % 2 === 1) inTemplate = !inTemplate;
        if (!wasIn && !inTemplate) continue; // 纯源码行，跳过
        if (wasIn && ticks % 2 === 1) continue; // 模板结束行
        for (const re of TS_SYNTAX) {
          if (re.test(line)) {
            failed.push(`${path}:${i + 1} ${line.trim().slice(0, 90)}`);
            break;
          }
        }
      }
    }
  }

  assert.deepEqual(
    failed,
    [],
    `模板字符串里混进了 TS 语法（编辑器执行的是纯 JS，会报语法错）：\n${failed.join('\n')}`,
  );
});