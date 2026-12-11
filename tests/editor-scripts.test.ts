import assert from 'node:assert/strict';
import test from 'node:test';
import { POUR_JS } from '../src/lceda/scripts/pour.ts';
import { GATE_COLLECT_JS } from '../src/lceda/fab-gate.ts';
import { BOARD_LIST_JS, pcbPickJs } from '../src/lceda/pcb-resolve.ts';

/**
 * 编辑器端脚本的规则。
 *
 * 这些脚本在嘉立创EDA里以纯 JS 执行。以前它们写在模板字符串里、靠 ${...} 注入参数，
 * 反引号和反斜杠会被模板转义破坏，出过 "Invalid regular expression"、
 * "Unexpected token '?'" 等错误，而外层只能看到一句「失败」。
 *
 * 现在的约定：
 *   · 脚本里不做任何插值（不出现 ${）
 *   · 参数从 __CLI__.args 读取，由 invoke 的 cliArgs 通过官方 --args 传入
 *   · 不含 TS 语法、不含反引号
 *
 * 每迁移一个脚本，把它加进 SCRIPTS 即可。
 */

const SCRIPTS: Record<string, string> = {
  'scripts/pour.ts POUR_JS': POUR_JS,
  'fab-gate.ts GATE_COLLECT_JS': GATE_COLLECT_JS,
  'pcb-resolve.ts BOARD_LIST_JS': BOARD_LIST_JS,
  'pcb-resolve.ts pcbPickJs("x")': pcbPickJs('x'),
};

const TS_TYPE = /\b(const|let|var)\s+\w+\s*:\s*[A-Za-z_$[]/;
const NON_NULL = /\]!\s*[;,)]/;

for (const [name, js] of Object.entries(SCRIPTS)) {
  test(`${name}：不含插值、反引号、TS 语法`, () => {
    assert.ok(js.length > 50, '脚本不应该为空');
    assert.ok(!js.includes('${'), '不能有模板插值，参数走 __CLI__.args');
    assert.ok(!js.includes('`'), '不能有反引号');
    assert.ok(!TS_TYPE.test(js), '不能有 TS 类型注解');
    assert.ok(!NON_NULL.test(js), '不能有非空断言');
  });

  test(`${name}：作为 JS 函数体语法合法`, () => {
    // 官方 CLI 把脚本当作 async 函数体执行，这里用同样的方式检查语法。
    // 只编译不运行，所以不需要编辑器。
    assert.doesNotThrow(() => new Function('return (async () => {' + js + '\n})'));
  });
}

test('用 __CLI__.args 的脚本，在 Node 侧能读到传入的参数', async () => {
  // 模拟官方 CLI 的参数注入方式，确认「参数不靠插值」这条路是通的。
  // 只验证参数读取这一步：脚本开头逐个从 __CLI__.args 取出字段。
  // 按内容截取（到 const rebuild 那一行为止），不要按行数截——
  // 第一版按前 6 行截，正好把最后一行截掉，读不到 rebuild。
  const lines = POUR_JS.split('\n');
  const endIdx = lines.findIndex((l) => l.startsWith('const rebuild'));
  assert.ok(endIdx > 0, '脚本开头应有 const rebuild = A.rebuild');
  const head = lines.slice(0, endIdx + 1).join('\n');
  const __CLI__ = { args: { nets: ['GND'], layers: [1], inset: 20, replace: true, rebuild: true } };
  const fn = new Function('__CLI__', head + '\nreturn { nets, layers, inset, replace, rebuild };');
  const got = fn(__CLI__);
  assert.deepEqual(got.nets, ['GND']);
  assert.equal(got.inset, 20);
  assert.equal(got.rebuild, true);
});
