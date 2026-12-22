/**
 * A 路径工作流：把实测通过的 invoke 调用固化成可复用函数。
 *
 * 每一步都在本机实测过（见 docs/decisions/D-006-A路径实测.md）：
 *   ensureProject → ensureBoard → searchDevice → placeComponent → getPinGeometry → drawWire
 *
 * 关键约定（都是踩出来的）：
 *  · createProject 之后必须 openProject + waitForReady，否则状态永远 notLoaded；
 *  · 所有内容查询要带 projectId / schematicName / pageName；
 *  · 放元件前必须先 openDocument(pageUuid)；
 *  · 导线几何用 **坐标数组** `[[x,y],…]`，不是对象数组；
 *  · 连通性由调用方保证——端点必须精确等于引脚坐标。
 */

import { invoke, type CliEnvelope } from './cli.ts';
import { TWO_LAYER_GUARD_JS } from './pcb-layers.ts';

export type LcedaContext = {
  sessionId: string;
  projectId: string;
  schematicName: string;
  pageName: string;
  cliPath?: string;
  /** 图页文档 uuid；有它才能 openDocument + waitForDocumentReady（避免静默失败） */
  pageUuid?: string;
  /** 原理图文档 uuid；用于 Board 关联与 PCB 同步 */
  schematicUuid?: string;
};

export type PinGeometry = {
  pinId: string;
  pinNumber: string;
  pinName: string;
  x: number;
  y: number;
  side: 'left' | 'right' | 'top' | 'bottom' | string;
  length: number;
  bodyBBox?: { minX: number; minY: number; maxX: number; maxY: number };
};

export type DeviceHit = {
  uuid: string;
  libraryUuid: string;
  name: string;
  symbolUuid?: string;
  footprintUuid?: string;
  supplierId?: string;
};

type PageTarget = Partial<Pick<LcedaContext,'projectId'|'pageUuid'>>;

// Read the active document inside the same SDK invocation as the write. Never switch pages here.
export function pageGuard({projectId,pageUuid}:PageTarget) {
  if (!projectId || !pageUuid) throw Error('缺少工程或图页身份');
  return `const guard = async () => {
    const p = await eda.dmt_Project.getCurrentProjectInfo();
    const project = ${JSON.stringify(projectId)};
    if ((p?.uuid || p?.projectUuid) !== project) throw Error('工程已切换');
    const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
    if (doc?.uuid !== ${JSON.stringify(pageUuid)} || (doc.parentProjectUuid && doc.parentProjectUuid !== project)) throw Error('目标图页未激活');
  };`;
}

function checkBoundPage(ctx:PageTarget) {
  return ctx.pageUuid ? pageGuard(ctx)+'await guard();' : '';
}

/** 执行一段 JS 并取出 value；失败时抛出带 CLI 原文的错误 */
async function run<T>(ctx: Pick<LcedaContext, 'sessionId' | 'cliPath'>, code: string, retries?:number): Promise<T> {
  const env = await invoke<T>(ctx.sessionId, code, {cliPath:ctx.cliPath,retries});
  if (!env.ok) {
    const err = env.error;
    const msg = typeof err === 'string' ? err : (err?.message ?? JSON.stringify(err));
    throw new Error(`invoke 失败：${msg}`);
  }
  return env.value as T;
}

/** 创建工程并等到就绪；createProject 失败时若已有就绪工程则复用。 */
export async function ensureProject(
  sessionId: string,
  name: string,
  opts: { cliPath?: string; reuse?: boolean } = {},
): Promise<{ projectId: string; reused: boolean; state: string }> {
  const reuse = opts.reuse === true;
  const code = `
    const info0 = async () => {
      try {
        const i = await eda.dmt_Project.getCurrentProjectInfo();
        return i ? { uuid: i.uuid || i.projectUuid || '', name: i.friendlyName || i.name || '' } : null;
      } catch (e) { return null; }
    };

    if (${reuse}) {
      const state0 = await eda.dmt_Project.getReadyState();
      const i = await info0();
      if (state0 === 'ready' && i && i.uuid) return { projectId: i.uuid, reused: true, state: state0 };
    }

    // **按官方签名传参，不吞错。**
    //
    // 官方签名（prodocs.easyeda.com/docs/cli-for-ai.md §8.2）：
    //   createProject(friendlyName, projectName?, teamUuid?, folderUuid?, description?, ...)
    // projectName 规则是「小写字母、数字、连字符」，省略时自动生成。
    //
    // 踩过的坑：原来只传一个 name，而且 name 是 'BoardWish_2026...' 这种带大写的，
    // 实测返回 undefined 却**不抛错**——于是 catch 里 err 是空串，
    // 最终报出「createFailed:」后面什么都没有，根本没法定位。
    // 新开一个裸编辑器窗口（ready=notLoaded、没有任何可复用工程）时必现。
    // **创建前先确认登录态。**
    //
    // 实测踩过：编辑器窗口是 ONLINE 模式、桥接正常，但登录态过期后
    // sys_Environment.getUserInfo() 返回空对象（keys 为空），
    // 此时 createProject 内部读用户拿到 undefined，抛出
    // "Cannot read properties of undefined (reading 'uuid')" / "(reading 'username')"。
    // Agent 看到这种报错完全无从下手，只会反复重试。
    // 这里提前判一次，把原因说清楚。
    let loginErr = '';
    try {
      const ui = await eda.sys_Environment.getUserInfo();
      const keys = ui && typeof ui === 'object' ? Object.keys(ui) : [];
      if (keys.length === 0) loginErr = 'NOT_LOGGED_IN';
    } catch (e) {
      loginErr = 'NOT_LOGGED_IN';
    }
    if (loginErr) {
      return { projectId: '', reused: false, state: 'notLoggedIn' };
    }

    const projName = ${JSON.stringify(name)}.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'board';
    let uuid = '';
    let err = '';
    // **重名会让 createProject 返回 undefined 且不抛错**（逐个参数形式隔离实测出来的）。
    // 本调用方传的工程名是固定的 'wish-eda'，第二次运行必撞名——
    // 表现就是「既无法创建、也没有可复用的就绪工程（createFailed:）」，错误信息还是空的。
    // 所以：先试原名，undefined 就依次加序号后缀重试。
    for (const suffix of ['', '-2', '-3', '-4', '-5', '-6']) {
      try {
        uuid = await eda.dmt_Project.createProject(
          ${JSON.stringify(name)} + (suffix ? ' ' + suffix.trim() : ''),
          projName + suffix,
          undefined,
          undefined,
          'created by lceda-agent',
        );
      } catch (e) {
        err = (e && e.message) ? e.message : String(e);
        break;
      }
      if (uuid) { err = ''; break; }
    }
    if (!uuid && !err) err = 'createProject 连续返回 undefined（未抛错）——通常是重名，且带后缀的名字也都被占用';

    if (!uuid) {
      // 创建失败：若当前已有就绪工程，直接复用（ONLINE 模式下创建可能受登录态影响）
      const state1 = await eda.dmt_Project.getReadyState();
      const i1 = await info0();
      if (state1 === 'ready' && i1 && i1.uuid) {
        return { projectId: i1.uuid, reused: true, state: state1 };
      }
      return { projectId: '', reused: false, state: 'createFailed:' + err };
    }

    const opened = await eda.dmt_Project.openProject(uuid);
    if (opened !== true) return { projectId: '', reused: false, state: 'openFailed' };
    const ready = await eda.dmt_Project.waitForReady(uuid, 20000);
    if (ready !== true) return { projectId: '', reused: false, state: 'projectNotReady' };
    for (let i = 0; i < 8; i++) {
      const active = await info0();
      if (active?.uuid === uuid) return { projectId: uuid, reused: false, state: 'ready' };
      await new Promise(resolve => setTimeout(resolve, 350));
    }
    return { projectId: '', reused: false, state: 'projectIdentityMismatch' };
  `;
  const r = await run<{ projectId: string; reused: boolean; state: string }>({ sessionId, ...opts }, code, 0);
  if (!r.projectId) {
    if (r.state === 'notLoggedIn') {
      throw new Error(
        '编辑器未登录（登录态已过期）。请在嘉立创EDA窗口里重新登录，然后重试。' +
          '这不是代码问题，重试 eda_project 不会成功',
      );
    }
    if (['openFailed', 'projectNotReady', 'projectIdentityMismatch'].includes(r.state)) {
      throw new Error('新建工程未成为已就绪的活动工程（' + r.state + '），已停止后续写入。');
    }
    throw new Error(`既无法创建、也没有可复用的就绪工程（${r.state}）`);
  }
  return r;
}

/** 建板 + 原理图 + 图页（PCB 随 Board 自动创建）。分步执行，便于定位失败点。 */
/**
 * 保证原理图名字唯一。
 *
 * 实测坑：`createSchematic(name)` 的 name 参数**不会**成为原理图名——
 * 它变成 `parentBoardName`，而原理图本身固定叫 `Schematic1`、`Schematic2`…
 * 后果：多个工程都有 `Schematic1` 时，所有需要 schematicName 的 Source API
 * 直接报 `INTERNAL_ERROR: 原理图名称不唯一: Schematic1`，整条链路不可用。
 *
 * 所以创建后必须显式改名成唯一名字。
 */
async function ensureUniqueSchematicName(
  ctx: Pick<LcedaContext, 'sessionId' | 'cliPath'>,
  schematicUuid: string,
  desiredName: string,
): Promise<string> {
  const safe = desiredName.replace(/[^\w\u4e00-\u9fa5-]/g, '_').slice(0, 48) || 'SCH';
  // 加 uuid 前 6 位，跨工程也不会撞
  const unique = `${safe}_${schematicUuid.slice(0, 6)}`;
  await run(ctx, `
    try {
      await eda.dmt_Schematic.modifySchematicName(${JSON.stringify(schematicUuid)}, ${JSON.stringify(unique)});
      try { await eda.dmt_Project.waitForReady(); } catch (e) {}
    } catch (e) {}
    return true;
  `);
  const info = await run<{ name?: string }>(
    ctx,
    `const i = await eda.dmt_Schematic.getSchematicInfo(${JSON.stringify(schematicUuid)}); return { name: i?.name };`,
  ).catch(() => ({}) as { name?: string });
  return info.name ?? unique;
}

export async function ensureBoard(
  ctx: Pick<LcedaContext, 'sessionId' | 'cliPath'> & { projectId: string },
  boardName: string,
  opts: { fresh?: boolean } = {},
): Promise<{
  schematicUuid: string;
  pageUuid: string;
  schematicName: string;
  pageName: string;
  boardName: string;
  created: boolean;
}> {
  // fresh：新建一个原理图（连带新页与 PCB），彻底隔离历史图面。
  // 实测：复用同名图页会把之前所有测试的元件叠在一起（一次能查出 164 条重叠），
  // 按位号过滤也没用——历史元件位号同样叫 U1/C1。
  if (opts.fresh) {
    await run(ctx, `
      try { await eda.dmt_Schematic.createSchematic(${JSON.stringify(boardName)}); } catch (e) {}
      try { await eda.dmt_Project.waitForReady(); } catch (e) {}
      return true;
    `);
    const fresh = await run<Array<{ uuid: string; name: string; parentBoardName?: string }>>(
      ctx,
      `
      let list = [];
      try { list = (await eda.dmt_Schematic.getAllSchematicsInfo()) || []; } catch (e) { list = []; }
      return list.map(s => ({ uuid: s.uuid, name: s.name, parentBoardName: s.parentBoardName }));
    `,
    );
    const picked = fresh.find((s) => s.parentBoardName === boardName) ?? fresh.find((s) => s.name === boardName) ?? fresh[fresh.length - 1];
    if (!picked) throw new Error('fresh 模式创建原理图失败');

    // 建板 + 建页
    await run(ctx, `
      try { await eda.dmt_Board.createBoard(${JSON.stringify(picked.uuid)}); } catch (e) {}
      try { await eda.dmt_Schematic.createSchematicPage(${JSON.stringify(picked.uuid)}); } catch (e) {}
      try { await eda.dmt_Project.waitForReady(); } catch (e) {}
      return true;
    `);

    const info = await run<{ name?: string; page?: Array<{ uuid: string; name: string }> }>(
      ctx,
      `const i = await eda.dmt_Schematic.getSchematicInfo(${JSON.stringify(picked.uuid)}); return { name: i?.name, page: (i?.page || []).map(p => ({ uuid: p.uuid, name: p.name })) };`,
    );
    const page = info.page?.[info.page.length - 1];
    if (!page) throw new Error('fresh 模式创建图页失败');

    // 改唯一名（否则 Source API 会因同名原理图拒绝工作）
    const uniqueName = await ensureUniqueSchematicName(ctx, picked.uuid, boardName);

    return {
      schematicUuid: picked.uuid,
      pageUuid: page.uuid,
      schematicName: uniqueName,
      pageName: page.name,
      boardName,
      created: true,
    };
  }
  // 1) 先看有没有现成的（按 boardName 匹配）
  const existing = await run<
    Array<{ uuid: string; name: string; parentBoardName?: string; page?: Array<{ uuid: string; name: string }> }>
  >(
    ctx,
    `
    let list = [];
    try { list = (await eda.dmt_Schematic.getAllSchematicsInfo()) || []; } catch (e) { list = []; }
    return list.map(s => ({ uuid: s.uuid, name: s.name, parentBoardName: s.parentBoardName, page: (s.page || []).map(p => ({ uuid: p.uuid, name: p.name })) }));
  `,
  );

  let schematicUuid = existing.find((s) => s.parentBoardName === boardName)?.uuid ?? '';
  let created = false;

  // 2) 没有就创建原理图。
  //    createSchematic 的返回值在实测中不稳定（有时 undefined），所以**创建后回读列表**定位实际文档，
  //    而不是依赖返回值。
  if (!schematicUuid) {
    await run<string>(ctx, `
      try { await eda.dmt_Schematic.createSchematic(${JSON.stringify(boardName)}); } catch (e) {}
      try { await eda.dmt_Project.waitForReady(); } catch (e) {}
      return '';
    `);
    created = true;

    const after = await run<Array<{ uuid: string; name: string; parentBoardName?: string }>>(
      ctx,
      `
      let list = [];
      try { list = (await eda.dmt_Schematic.getAllSchematicsInfo()) || []; } catch (e) { list = []; }
      return list.map(s => ({ uuid: s.uuid, name: s.name, parentBoardName: s.parentBoardName }));
    `,
    );
    // 优先按归属匹配，其次按名字，最后取最后一个（通常是刚创建的）
    schematicUuid =
      after.find((s) => s.parentBoardName === boardName)?.uuid ??
      after.find((s) => s.name === boardName)?.uuid ??
      after[after.length - 1]?.uuid ??
      '';
    if (!schematicUuid) throw new Error(`createSchematic 后回读列表仍为空（现有 ${after.length} 个原理图）`);
  }

  // 3) 回读归属（官方要求：必须先看 parentBoardName 再决定要不要建板）
  const info = await run<{ name?: string; parentBoardName?: string; page?: Array<{ uuid: string; name: string }> }>(
    ctx,
    `const i = await eda.dmt_Schematic.getSchematicInfo(${JSON.stringify(schematicUuid)}); return i ? { name: i.name, parentBoardName: i.parentBoardName, page: (i.page || []).map(p => ({ uuid: p.uuid, name: p.name })) } : {};`,
  ).catch(() => ({}) as { name?: string; parentBoardName?: string; page?: Array<{ uuid: string; name: string }> });

  // 4) 游离原理图则建板
  if (!info.parentBoardName) {
    const boardResult = await run<string | undefined>(
      ctx,
      `try { const b = await eda.dmt_Board.createBoard(${JSON.stringify(schematicUuid)}); await eda.dmt_Project.waitForReady(); return typeof b === 'string' ? b : ''; } catch (e) { return 'ERR:' + (e && e.message ? e.message : String(e)); }`,
    ).catch((e) => `THROW:${(e as Error).message}`);
    if (typeof boardResult === 'string' && boardResult.startsWith('ERR:')) {
      throw new Error(`createBoard 失败：${boardResult.slice(4)}`);
    }
  }

  // 5) 图页：没有就建
  let page = info.page?.[0];
  if (!page) {
    await run(ctx, `try { await eda.dmt_Schematic.createSchematicPage(${JSON.stringify(schematicUuid)}); } catch (e) {} await eda.dmt_Project.waitForReady(); return true;`);
    const again = await run<{ name?: string; page?: Array<{ uuid: string; name: string }> }>(
      ctx,
      `const i = await eda.dmt_Schematic.getSchematicInfo(${JSON.stringify(schematicUuid)}); return { name: i?.name, page: (i?.page || []).map(p => ({ uuid: p.uuid, name: p.name })) };`,
    );
    page = again.page?.[0];
  }

  if (!page) throw new Error('图页创建后仍读不到');

  const uniqueName = await ensureUniqueSchematicName(ctx, schematicUuid, boardName);

  return {
    schematicUuid,
    pageUuid: page.uuid,
    schematicName: uniqueName,
    pageName: page.name,
    boardName,
    created,
  };
}

/** 从官方综合库搜索器件 */
export async function searchDevice(
  ctx: Pick<LcedaContext, 'sessionId' | 'cliPath'>,
  keyword: string,
  limit = 10,
): Promise<DeviceHit[]> {
  const code = `
    const r = await eda.lib_Device.search(${JSON.stringify(keyword)});
    return (r || []).slice(0, ${limit}).map(d => ({
      uuid: d.uuid, libraryUuid: d.libraryUuid, name: d.name,
      symbolUuid: d.symbolUuid, footprintUuid: d.footprintUuid, supplierId: d.supplierId
    }));
  `;
  return run(ctx, code);
}

/**
 * 按 LCSC C 码精确找库器件。
 *
 * 必须精确匹配 `supplierId`：模糊搜索会把不相关器件排在前面
 * （实测搜 "C2286" 返回的是 LTC2286/SN9C2286 这类无关项）。
 */
export async function findDeviceByLcsc(
  ctx: Pick<LcedaContext, 'sessionId' | 'cliPath'>,
  lcsc: string,
  name?:string,
): Promise<DeviceHit | null> {
  const code = lcsc.trim().toUpperCase();
  const hits = await searchDevice(ctx, code, 20);
  const exact = hits.find((h) => (h.supplierId ?? '').toUpperCase() === code);
  if(exact&&name&&exact.name!==name)return null;
  if(exact||!name||typeof name!=='string'||name.length>120||name===code)return exact??null;
  const byName=await searchDevice(ctx,name,20);
  return byName.find(h=>h.name===name&&h.supplierId?.toUpperCase()===code)??null;
}

/** 激活图页（放元件/读引脚前必须做） */
export async function activatePage(
  ctx: Pick<LcedaContext, 'sessionId' | 'cliPath'>,
  pageUuid: string,
): Promise<void> {
  await run(ctx, `
    await eda.dmt_EditorControl.openDocument(${JSON.stringify(pageUuid)});
    await new Promise(r => setTimeout(r, 500));
    return true;
  `);
}

export type FrozenDevice = { libraryUuid: string; deviceUuid: string; symbolUuid: string; footprintUuid: string };
type FrozenSelection = { frozen: FrozenDevice; name?: string; supplierId: string };

// Resolve only the approved device. Check the active page again after the asynchronous library read.
function frozenDeviceProbe(ctx: PageTarget, {frozen, name, supplierId}: FrozenSelection) {
  const ids = ['libraryUuid','deviceUuid','symbolUuid','footprintUuid'] as const;
  if (!frozen || Array.isArray(frozen) || Object.keys(frozen).length !== ids.length || frozen.libraryUuid === 'project' ||
      !ids.every(k => Object.hasOwn(frozen,k) && typeof frozen[k] === 'string' && frozen[k].trim()) ||
      typeof name !== 'string' || !name.trim() || !/^C[1-9]\d*$/.test(supplierId)) {
    throw Object.assign(Error('缺少核准的系统库身份、订货号或立创编号'), {code:'IDENTITY_MISMATCH'});
  }
  return `
    ${pageGuard(ctx)}
    await guard();
    const expected = ${JSON.stringify(frozen)}, name = ${JSON.stringify(name)}, lcsc = ${JSON.stringify(supplierId)};
    const refused = {componentId:'', mismatch:true};
    const lib = await eda.lib_LibrariesList.getSystemLibraryUuid();
    if (lib !== expected.libraryUuid) return refused;
    const d = await eda.lib_Device.get(expected.deviceUuid, lib);
    const a = d?.association, p = d?.property, extra = p?.otherProperty || {};
    if (!a || d.uuid !== expected.deviceUuid || d.libraryUuid !== lib || d.name !== name ||
        p?.manufacturerId !== name || p.supplier !== 'LCSC' || p.supplierId !== lcsc ||
        (extra['Manufacturer Part'] ?? name) !== name || (extra.Supplier ?? 'LCSC') !== 'LCSC' ||
        (extra['Supplier Part'] ?? lcsc) !== lcsc) return refused;
    for (const field of ['symbol','footprint']) {
      const id = expected[field+'Uuid'];
      const matches = item => item?.uuid === id && item.libraryUuid === lib;
      if (a[field+'Uuid'] !== id || !matches(a[field])) return refused;
      const items = a[field+'s'];
      if (items !== undefined) {
        const primary = Array.isArray(items) && items.filter(x => x?.isPrimary === true);
        if (primary.length !== 1 || !matches(primary[0])) return refused;
      }
    }
    const frozen = {libraryUuid:lib, deviceUuid:d.uuid, symbolUuid:a.symbol.uuid, footprintUuid:a.footprint.uuid};
    const target = {libraryType:'DEVICE', libraryUuid:lib, uuid:d.uuid};
    await guard();
  `;
}

/** 放置元件，返回 primitiveId 和可选的系统库身份回执 */
export async function placeComponent(
  ctx: Pick<LcedaContext, 'sessionId' | 'cliPath'> & PageTarget,
  device: { uuid: string; libraryUuid: string } | FrozenSelection,
  x: number,
  y: number,
): Promise<{ componentId: string; frozen?: FrozenDevice; instance?: FrozenDevice; mismatch?: boolean }> {
  const probe = 'frozen' in device ? frozenDeviceProbe(ctx, device) : `
    ${checkBoundPage(ctx)}
    const target = { libraryType: 'DEVICE', libraryUuid: ${JSON.stringify(device.libraryUuid)}, uuid: ${JSON.stringify(device.uuid)} };
  `;
  const code = `
    ${probe}
    const comp = await eda.sch_PrimitiveComponent.create(target, ${x}, ${y});
    if (!comp) return { componentId: '' };
    const componentId = typeof comp.getState_PrimitiveId === 'function' ? comp.getState_PrimitiveId() : String(comp);
    ${'frozen' in device ? `
      await guard();
      const found = (await eda.sch_PrimitiveComponent.getAll('part')).filter(c =>
        (c.getState_PrimitiveId?.() ?? c.primitiveId) === componentId);
      await guard();
      if (!componentId || found.length !== 1) return refused;
      const [created] = found;
      const links = [created.getState_Component?.() ?? created.component,
        created.getState_Symbol?.() ?? created.symbol, created.getState_Footprint?.() ?? created.footprint];
      if (links.some(link => link?.libraryUuid !== lib || !link.uuid)) return refused;
      const instance = {libraryUuid:lib, deviceUuid:links[0].uuid, symbolUuid:links[1].uuid, footprintUuid:links[2].uuid};
      // Pro may allocate project-local IDs for all three links, keeping the system library UUID.
      const keys = ['deviceUuid','symbolUuid','footprintUuid'];
      if (!keys.every(k => frozen[k] === instance[k]) &&
          !(keys.every(k => /^[0-9a-f]{32}$/i.test(frozen[k]) && /^[0-9a-f]{16}$/i.test(instance[k])) &&
            new Set(links.map(link => link.uuid)).size === 3)) return refused;
      return {componentId, frozen, instance};` : 'return {componentId};'}
  `;
  return run(ctx, code, 0);
}

/**
 * 清空当前图页的所有图元（元件 + 导线）。
 *
 * 为什么需要：`createSchematic` 在某些客户端状态会**静默返回 null**，
 * 但 `createSchematicPage` 仍然成功——结果是原理图被复用、图页一路堆到 P10，
 * 每次"新建画布"其实都落在同一个有内容的页上，元件越叠越多（实测 P10 攒了 14 个）。
 * 所以 `fresh` 的语义改成"保证拿到干净画布"：新建失败就直接清空当前页。
 *
 * 只清当前页，不碰其他页（其他页可能是用户的项目内容）。
 */
/**
 * 清空一个原理图页上的全部电气图元。
 *
 * **必须按 componentType 逐个清，不能只调 `getAll()`。**
 * 实测：`sch_PrimitiveComponent.getAll()` 不传类型时**只返回 `part`**（器件），
 * 电源符号（netflag）、网络端口（netport）等类型统统查不到——
 * 于是 `eda_project({fresh:true})` 清完后电源符号还留在图上，
 * 新画的一叠加就成了「GND × 8、U1 左侧符号叠成一团」。
 *
 * 另外 `sch_PrimitiveAttribute` **官方不支持删除**，只能改可见性：
 * 删器件时它的属性会残留成孤儿，孤儿照样渲染。所以这里额外把
 * 孤儿属性全部设为不可见，让画布在视觉上真正干净。
 */
/**
 * 清空 PCB 上的**走线与过孔**（保留板框、器件、焊盘、丝印）。
 *
 * **为什么必须有**：`eda_project({fresh:true})` 原来只清原理图页，
 * PCB 上的走线和过孔一条不动。实测同一个 Board 连跑几次之后：
 *   · 过孔攒到 17 个（这次只打了 2 个）
 *   · 旧走线和新的叠在一起
 *   · DRC 报一堆「过孔压在焊盘上」——全是历史残留，看着像新问题
 *
 * 这是同一类问题第四次出现（丝印残留 / 符号残留 / 属性残留 / 现在走线残留）：
 * **增量创建而不清理**。所有带 replace 语义的操作都该先清。
 *
 * 只清指定双层板的启用铜层走线及过孔，保留板框、丝印等图形。
 */
export async function clearPcb(
  ctx: Pick<LcedaContext, 'sessionId' | 'cliPath' | 'projectId'> & { pcbUuid: string; restorePageUuid?: string },
): Promise<{ lines: number; vias: number; ok: boolean }> {
  const code = `
    ${pageGuard({projectId:ctx.projectId,pageUuid:ctx.pcbUuid})}
    const pu = ${JSON.stringify(ctx.pcbUuid)};
    const project = await eda.dmt_Project.getCurrentProjectInfo();
    if ((project?.uuid || project?.projectUuid) !== ${JSON.stringify(ctx.projectId)}) throw Error('工程已切换');
    const boards = await eda.dmt_Board.getAllBoardsInfo();
    if (!boards.some(b => b.pcb?.uuid === pu)) throw Error('找不到目标 PCB');
    await eda.dmt_EditorControl.openDocument(pu);
    if (!await eda.dmt_EditorControl.waitForDocumentReady(pu, 20000)) throw Error('PCB 未就绪');

    const checkTarget = async () => {
      ${TWO_LAYER_GUARD_JS}
      await guard();
      return { ok:true, copper:layerEvidence.activeCopper };
    };
    await guard();
    const lines = await eda.pcb_PrimitiveLine.getAll();
    const vias = await eda.pcb_PrimitiveVia.getAll();
    const target = await checkTarget();
    if (!target.ok) throw Error(target.err);
    const isTrace = l => target.copper.includes(Number(l.layer));
    const lineIds = lines.filter(isTrace).map(l => l.primitiveId);
    const viaIds = vias.map(v => v.primitiveId);
    if ([...lineIds, ...viaIds].some(id => !id)) throw Error('图元标识缺失');
    if (lineIds.length) await eda.pcb_PrimitiveLine.delete(lineIds);
    if (viaIds.length) {
      const current = await checkTarget();
      if (!current.ok) throw Error(current.err);
      await eda.pcb_PrimitiveVia.delete(viaIds);
    }

    await new Promise(r => setTimeout(r, 600));
    const leftL = (await eda.pcb_PrimitiveLine.getAll()).filter(isTrace).length;
    const leftV = (await eda.pcb_PrimitiveVia.getAll()).length;
    const final = await checkTarget();
    if (!final.ok) throw Error(final.err);

    // **清完必须切回原理图页。**
    // 踩过的坑：这里 openDocument 到 PCB 之后没切回，
    // 后续 eda_place 就在 PCB 文档上执行，报
    // 「sch_PrimitiveComponent.create」失败 —— 整条流程断掉。
    const backTo = ${JSON.stringify(ctx.restorePageUuid ?? '')};
    if (backTo) {
      await eda.dmt_EditorControl.openDocument(backTo);
      if (!await eda.dmt_EditorControl.waitForDocumentReady(backTo, 20000)) throw Error('无法恢复原理图页');
      ${ctx.restorePageUuid ? checkBoundPage({projectId:ctx.projectId,pageUuid:ctx.restorePageUuid}) : ''}
    }
    return { lines: lineIds.length, vias: viaIds.length, ok: leftL === 0 && leftV === 0 };
  `;
  const r = await run<{ lines: number; vias: number; ok: boolean }>(ctx, code, 0);
  return r ?? { lines: 0, vias: 0, ok: false };
}

export async function clearPage(
  ctx: Pick<LcedaContext, 'sessionId' | 'cliPath' | 'pageUuid'>,
): Promise<{ components: number; wires: number; netFlags: number; hiddenAttrs: number; ok: boolean }> {
  const code = `
    const pageUuid = ${JSON.stringify(ctx.pageUuid ?? '')};
    if (pageUuid) {
      await eda.dmt_EditorControl.openDocument(pageUuid);
      await eda.dmt_EditorControl.waitForDocumentReady(pageUuid, 20000);
    }

    const TYPES = ['part', 'netflag', 'netport', 'nonElectrical_symbol', 'short_symbol', 'offPageConnector', 'diffPairsFlag', 'block_symbol'];
    let components = 0, netFlags = 0;
    const wires = (await eda.sch_PrimitiveWire.getAll().catch(() => [])) || [];

    // 1) 先删导线
    if (wires.length > 0) {
      try { await eda.sch_PrimitiveWire.delete(wires.map(w => w.primitiveId)); } catch (e) {}
    }

    // 2) 再按类型逐个删器件/符号（getAll() 不传类型只给 part）
    for (const t of TYPES) {
      const list = (await eda.sch_PrimitiveComponent.getAll(t).catch(() => [])) || [];
      if (list.length === 0) continue;
      const ids = list.map(c => c.primitiveId).filter(Boolean);
      if (ids.length > 0) {
        try { await eda.sch_PrimitiveComponent.delete(ids); } catch (e) {}
      }
      if (t === 'part') components += ids.length;
      else netFlags += ids.length;
    }
    await new Promise(r => setTimeout(r, 600));

    // 3) 孤儿属性：删不掉，但可以全部设为不可见（否则残影还挂在图上）
    let hiddenAttrs = 0;
    try {
      const aliveComps = [];
      for (const t of TYPES) {
        const l = (await eda.sch_PrimitiveComponent.getAll(t).catch(() => [])) || [];
        for (const x of l) aliveComps.push(String(x.primitiveId || ''));
      }
      const alive = new Set(aliveComps);
      const attrs = (await eda.sch_PrimitiveAttribute.getAll().catch(() => [])) || [];
      const toHide = [];
      for (const a of attrs) {
        const pid = String(a.parentPrimitiveId || '');
        const visible = a.valueVisible === true || a.keyVisible === true;
        if (!visible) continue;
        if (!pid || !alive.has(pid)) toHide.push(a.primitiveId);
      }
      for (const id of toHide) {
        try {
          await eda.sch_PrimitiveAttribute.modify(id, { keyVisible: false, valueVisible: false });
          hiddenAttrs++;
        } catch (e) {}
      }
    } catch (e) {}

    // 4) 复核：所有类型都应为 0
    let left = 0;
    for (const t of TYPES) {
      left += (((await eda.sch_PrimitiveComponent.getAll(t).catch(() => [])) || []).length);
    }
    const leftW = (((await eda.sch_PrimitiveWire.getAll().catch(() => [])) || []).length);
    return { components, wires: wires.length, netFlags, hiddenAttrs, ok: left === 0 && leftW === 0 };
  `;
  const r = await run<{ components: number; wires: number; netFlags: number; hiddenAttrs: number; ok: boolean }>(ctx, code);
  return r ?? { components: 0, wires: 0, netFlags: 0, hiddenAttrs: 0, ok: false };
}

/**
 * 读引脚几何（含 side / length / bodyBBox）。
 *
 * 实测坑：`sch_SourcePin.getGeometry` 依赖**完整且正确**的 `projectId`
 * （传截断的 uuid 它不报错，直接返回空数组）。空数组会被上层误判成
 * "这个器件没有引脚定义"，从而错误地拒绝放置。
 *
 * 所以这里做两级回退：
 *  1. Source API（信息最全，有 side/length/bodyBBox）；
 *  2. 图元 API `getAllPinsByPrimitiveId`（不需要 projectId，只有 x/y/名称）；
 *     side 用引脚相对元件中心的位置推断。
 */
export async function getPinGeometry(ctx: LcedaContext, primitiveId: string): Promise<PinGeometry[]> {
  const sourceCode = `
    const r = await eda.sch_SourcePin.getGeometry({
      projectId: ${JSON.stringify(ctx.projectId)},
      schematicName: ${JSON.stringify(ctx.schematicName)},
      pageName: ${JSON.stringify(ctx.pageName)},
      primitiveId: ${JSON.stringify(primitiveId)}
    });
    if (!r || r.ok === false) return [];
    return (r.value || []).map(p => ({
      pinId: p.pinId, pinNumber: p.pinNumber, pinName: p.pinName,
      x: p.x, y: p.y, side: p.side, length: p.length, bodyBBox: p.bodyBBox
    }));
  `;

  const fromSource = await run<PinGeometry[]>(ctx, sourceCode).catch(() => [] as PinGeometry[]);
  if (fromSource.length > 0) return fromSource;

  // 回退：图元 API，不依赖 projectId
  const fallbackCode = `
    const comps = await eda.sch_PrimitiveComponent.getAll();
    const comp = (comps || []).find(c => String(c.primitiveId) === ${JSON.stringify(primitiveId)});
    const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(${JSON.stringify(primitiveId)}).catch(() => []);
    if (!pins || pins.length === 0) return [];
    const cx = comp ? Number(comp.x) : null;
    const cy = comp ? Number(comp.y) : null;
    const xs = pins.map(p => Number(p.x));
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    return pins.map(p => {
      const x = Number(p.x), y = Number(p.y);
      // 没有任何 side 信息时，用相对元件中心的方位推断
      let side = 'left';
      if (cx !== null && Math.abs(x - cx) > 1) side = x < cx ? 'left' : 'right';
      else if (cy !== null && Math.abs(y - cy) > 1) side = y > cy ? 'top' : 'bottom';
      return {
        pinId: String(p.pinNumber ?? ''),
        pinNumber: String(p.pinNumber ?? ''),
        pinName: String(p.pinName ?? ''),
        x, y, side,
        length: Number(p.pinLength ?? 10),
      };
    });
  `;

  return run<PinGeometry[]>(ctx, fallbackCode).catch(() => [] as PinGeometry[]);
}

/** 画一条折线导线（坐标数组格式），返回组 id 与网络名 */
export async function drawWire(
  ctx: LcedaContext,
  points: Array<[number, number]>,
  net?: string,
  documentWire=false,
): Promise<{ wireId: string; net?: string; err?: string }> {
  if(documentWire)return run(ctx,`
    const line=${JSON.stringify(points)}, net=${JSON.stringify(net)};
    ${pageGuard(ctx)}
    await guard();
    const snapshot=async()=>JSON.stringify((await eda.sch_PrimitiveWire.getAll()).map(w=>[w.primitiveId,w.net,w.line]));
    const before=await snapshot();
    await guard();
    let wire;
    try{wire=await eda.sch_PrimitiveWire.create(line.flat(),net)}
    catch(error){
      if(!String(error).includes('create failed'))throw error;
      if((await eda.sch_Document.waitForAllDocsConsistent())?.ok!==true)throw error;
      await new Promise(r=>setTimeout(r,400));
      await guard();
      if(before!==await snapshot())throw error;
      await guard();
      wire=await eda.sch_PrimitiveWire.create(line.reverse().flat(),net);
    }
    return {wireId:wire?.getState_PrimitiveId?.()||wire?.primitiveId||''};
  `,0);
  const code = `
    const r = await eda.sch_SourcePrimitiveWire.add({
      projectId: ${JSON.stringify(ctx.projectId)},
      schematicName: ${JSON.stringify(ctx.schematicName)},
      pageName: ${JSON.stringify(ctx.pageName)},
      line: ${JSON.stringify(points)}${net ? `,\n      net: ${JSON.stringify(net)}` : ''}
    });
    if (!r || r.ok === false) return { wireId: '', err: JSON.stringify(r && r.error) };
    return { wireId: r.value.primitiveId, net: r.value.net };
  `;
  return run(ctx, code);
}

// 保存后，同一条折线可能变成两个各自有方向的端点对。只合并共享拐点的正交两段。
export function wirePoints(line: unknown) {
  if (!Array.isArray(line) || line.length % 2 || !line.every(Number.isFinite)) return [];
  const points = Array.from({length:line.length/2}, (_,i) => ({x:line[2*i] as number, y:line[2*i+1] as number}));
  if (points.length !== 4) return points;
  const [p,q,r,s] = points;
  for (const [a,corner] of [[p,q],[q,p]]) for (const [other,b] of [[r,s],[s,r]]) {
    if (corner.x !== other.x || corner.y !== other.y) continue;
    if (a.x !== b.x && a.y !== b.y && ((a.x === corner.x && b.y === corner.y) ||
        (a.y === corner.y && b.x === corner.x))) return [a,corner,b];
  }
  return points;
}

/** 列当前页面的导线（验证用）。
 *
 * 实测坑：wire 对象上没有 getState_Net() 方法，`net` 是直接属性
 * （keys: async/primitiveType/line/net/color/lineWidth/lineType/primitiveId）。
 * 早期按 getState_Net?.() 读会全部返回空 → intent 检查误报"全部缺失"。
 * 这里兼容两种形态：属性优先，方法兜底。
 */
export async function listWires(
  ctx: Pick<LcedaContext, 'sessionId' | 'cliPath'> & { pageUuid?: string },
): Promise<Array<{ id: string; net: string; points: Array<{ x: number; y: number }> }>> {
  const code = `
    // 同上：先激活图页，避免跨进程时读不到
    if (${JSON.stringify(ctx.pageUuid ?? '')}) {
      try {
        await eda.dmt_EditorControl.openDocument(${JSON.stringify(ctx.pageUuid ?? '')});
        await eda.dmt_EditorControl.waitForDocumentReady(${JSON.stringify(ctx.pageUuid ?? '')}, 20000);
      } catch (e) {}
    }
    const ws = await eda.sch_PrimitiveWire.getAll();
    return (ws || []).map(w => {
      const net = (typeof w.net === 'string' && w.net) ? w.net
        : (typeof w.getState_Net === 'function' ? String(w.getState_Net() || '') : '');
      const id = (typeof w.primitiveId === 'string' && w.primitiveId) ? w.primitiveId
        : (typeof w.getState_PrimitiveId === 'function' ? String(w.getState_PrimitiveId() || '') : String(w.primitiveId || ''));
      return { id, net, line:w.line };
    });
  `;
  const wires = await run<{id:string; net:string; line:unknown}[]>(ctx, code);
  return wires.map(({id, net, line}) => ({id, net, points:wirePoints(line)}));
}

/** 列当前页面的元件（验证用）。属性优先，方法兜底（同 listWires 的坑）。 */
export async function listComponents(
  ctx: Pick<LcedaContext, 'sessionId' | 'cliPath'> & { pageUuid?: string },
): Promise<Array<{ id: string; designator: string }>> {
  const code = `
    // **先激活图页再读。**
    // 踩过的坑：跨进程重开（比如跨会话恢复）时，编辑器当前活动文档可能停在 PCB
    // 或者干脆没打开，sch_PrimitiveComponent.getAll() 会直接失败：
    // "请先调用 dmt_EditorControl.openDocument(<原理图图页 uuid>) 激活目标图页"。
    // 原来这里假定「别人已经激活过」，跨进程就不成立了。
    if (${JSON.stringify(ctx.pageUuid ?? '')}) {
      try {
        await eda.dmt_EditorControl.openDocument(${JSON.stringify(ctx.pageUuid ?? '')});
        await eda.dmt_EditorControl.waitForDocumentReady(${JSON.stringify(ctx.pageUuid ?? '')}, 20000);
      } catch (e) {}
    }
    const cs = await eda.sch_PrimitiveComponent.getAll();
    return (cs || []).map(c => {
      const des = (typeof c.designator === 'string' && c.designator) ? c.designator
        : (typeof c.getState_Designator === 'function' ? String(c.getState_Designator() || '') : '');
      const id = (typeof c.primitiveId === 'string' && c.primitiveId) ? c.primitiveId
        : (typeof c.getState_PrimitiveId === 'function' ? String(c.getState_PrimitiveId() || '') : String(c.primitiveId || ''));
      return { id, designator: des };
    });
  `;
  return run(ctx, code);
}

/** 读单个元件的位号（放完立即回读，用于建立 C 码 → 位号映射）。
 *  属性优先、方法兜底（对象形态见 listWires 的注释）。 */
export async function getDesignator(
  ctx: Pick<LcedaContext, 'sessionId' | 'cliPath'>,
  primitiveId: string,
): Promise<string> {
  const code = `
    const all = await eda.sch_PrimitiveComponent.getAll();
    const hit = (all || []).find(c => String(c.primitiveId ?? '') === ${JSON.stringify(primitiveId)}
      || (typeof c.getState_PrimitiveId === 'function' && c.getState_PrimitiveId() === ${JSON.stringify(primitiveId)}));
    if (!hit) return '';
    if (typeof hit.designator === 'string' && hit.designator) return hit.designator;
    return typeof hit.getState_Designator === 'function' ? String(hit.getState_Designator() || '') : '';
  `;
  return run(ctx, code);
}

/**
 * 写入位号。
 *
 * 实测：刚放置的元件位号是 `U?`（只有前缀），`getState_Designator()` 读回也是 `U?`。
 * 必须用 `modify(id, { designator })` 显式写入，编辑器才会显示成 `U1`。
 */
export async function setDesignator(
  ctx: Pick<LcedaContext, 'sessionId' | 'cliPath'> & PageTarget,
  primitiveId: string,
  designator: string,
): Promise<boolean> {
  const code = `
    ${checkBoundPage(ctx)}
    try {
      await eda.sch_PrimitiveComponent.modify(${JSON.stringify(primitiveId)}, { designator: ${JSON.stringify(designator)} });
      return true;
    } catch (e) { return false; }
  `;
  return run(ctx, code);
}

/**
 * 在指定坐标放一个网络标签。
 *
 * 原理图可读性的关键：**同名网络标签自动连通**，所以不需要拉长线。
 * 实测参数：`{ projectId, schematicName, pageName, net, x, y }`。
 */
export async function addNetLabel(ctx: LcedaContext, x: number, y: number, net: string): Promise<string> {
  const code = `
    ${checkBoundPage(ctx)}
    try {
      const r = await eda.sch_SourcePrimitiveAttribute.addNetLabel({
        projectId: ${JSON.stringify(ctx.projectId)},
        schematicName: ${JSON.stringify(ctx.schematicName)},
        pageName: ${JSON.stringify(ctx.pageName)},
        net: ${JSON.stringify(net)},
        x: ${x}, y: ${y}
      });
      return (r && r.ok === false) ? '' : (r?.value?.primitiveId || '');
    } catch (e) { return ''; }
  `;
  return run(ctx, code, 0);
}

/** 放电源/地符号（比标签更符合行业习惯）。
 *
 * 官方签名：`createNetFlag(identification, net, x, y, rotation?, mirror?)`。
 * 实测：**符号的引脚就在锚点 (x, y)**，所以把锚点放在导线端点上即可电气连通。
 * 注意 `net` 是必填参数——曾写作「net 为空就省略」，会导致 x/y 前移到 net 位置而错位。
 */
export async function createNetFlag(
  ctx: LcedaContext,
  kind: 'Power' | 'Ground',
  x: number,
  y: number,
  net?: string,
): Promise<string> {
  // net 必填：空串时退回 kind 作为网络名（GND / Power 的默认语义仍在）
  const netName = (net ?? '').trim() || (kind === 'Ground' ? 'GND' : 'VCC');
  const code = `
    ${checkBoundPage(ctx)}
    try {
      const r = await eda.sch_PrimitiveComponent.createNetFlag(
        ${JSON.stringify(kind)}, ${JSON.stringify(netName)}, ${x}, ${y}
      );
      if (!r) return '';
      if (r.ok === false) return '';
      const cid = r.primitiveId || (r.value && r.value.primitiveId) || '';
      if (!cid) return '';

      // ---- 只保留一个可见的网络名 ----
      //
      // 实测：一个电源符号带 17 条属性，其中**多条都渲染成同一个网络名**
      // （GND × 6、VBUS_5V × 5、VCC_3V3 × 5），图上就成了六个叠在一起的 "GND"。
      // 这是「原理图丝印错误过多」的真正来源 —— 不是符号多了，是**同一符号的文字重复显示**。
      //
      // 而且 \`sch_PrimitiveAttribute\` 官方明确「不支持删除」，
      // 只能改可见性：把重复的关掉，留一个。
      try {
        const attrs = (await eda.sch_PrimitiveAttribute.getAll()) || [];
        const mine = attrs.filter(a => String(a.parentPrimitiveId || '') === String(cid));
        let kept = false;
        for (const a of mine) {
          const val = String(a.value || '').trim();
          const isNetText = val === ${JSON.stringify(netName)};
          if (!isNetText) {
            // 非网络名（Unique ID / Add into BOM 之类）一律不显示
            if (a.keyVisible !== false || a.valueVisible !== false) {
              try { await eda.sch_PrimitiveAttribute.modify(a.primitiveId, { keyVisible: false, valueVisible: false }); } catch (e) {}
            }
            continue;
          }
          if (!kept) {
            // 第一个网络名：只显示值，不显示 key
            try { await eda.sch_PrimitiveAttribute.modify(a.primitiveId, { keyVisible: false, valueVisible: true }); } catch (e) {}
            kept = true;
          } else {
            // 后续重复的：全部关掉
            try { await eda.sch_PrimitiveAttribute.modify(a.primitiveId, { keyVisible: false, valueVisible: false }); } catch (e) {}
          }
        }
      } catch (e) {}

      return cid;
    } catch (e) { return ''; }
  `;
  return run(ctx, code);
}

/**
 * 把指定网络的标签恢复为可见。
 *
 * 背景：dedupeAttributeText 以前的存活列表只收录器件，而网络标签的父图元是导线，
 * 于是标签被当成孤儿全部关掉。规则修正后新标签不会再被误关，
 * 但**以前被关掉的不会自己恢复**，eda_wiring 在网络表不变时又会跳过、不重新创建标签。
 * 所以连线结束时显式恢复一次。
 *
 * 只处理「父图元是导线、内容是本次声明的网络名、当前不可见」的属性，
 * 不碰其他文字，避免把本来就该隐藏的重复文字重新显示出来。
 *
 * 注意：写入是异步的，设置后要等约 1 秒才能读到，这里设置完不回读。
 * 返回恢复的数量。
 */
export async function restoreNetLabels(ctx: LcedaContext, nets: string[]): Promise<number> {
  if (nets.length === 0) return 0;
  const code = `
    const NETS = ${JSON.stringify(nets.map((n) => String(n)))};
    const wires = (await eda.sch_PrimitiveWire.getAll().catch(() => [])) || [];
    const wireIds = new Set(wires.map(w => String(w.primitiveId || '')));
    const attrs = (await eda.sch_PrimitiveAttribute.getAll().catch(() => [])) || [];
    let restored = 0;
    for (const a of attrs) {
      const val = String(a.value || '').trim();
      if (NETS.indexOf(val) < 0) continue;
      if (!wireIds.has(String(a.parentPrimitiveId || ''))) continue;
      if (a.valueVisible === true || a.keyVisible === true) continue;
      ${checkBoundPage(ctx)}
      try {
        await eda.sch_PrimitiveAttribute.modify(String(a.primitiveId || ''), { keyVisible: false, valueVisible: true });
        restored++;
      } catch (e) {}
    }
    return restored;
  `;
  const r = await run<number>(ctx, code);
  return typeof r === 'number' ? r : 0;
}

/**
 * 清理画面上「重复显示」的属性文字（不删图元，只关可见性）。
 *
 * 背景：`sch_PrimitiveAttribute` 不支持删除，而删器件/符号时属性会残留成孤儿，
 * 孤儿属性**照样渲染**，于是图上堆出 GND × 17 这种乱象。
 * 这里把「同一父图元下重复的同一段文字」只留一个可见，其余关掉。
 *
 * 同时处理**孤儿属性**（parentPrimitiveId 指向已不存在的图元）→ 全部关掉。
 */
export async function dedupeAttributeText(
  ctx: LcedaContext,
): Promise<{ hidden: number; orphans: number }> {
  const code = `
    const comps = (await eda.sch_PrimitiveComponent.getAll().catch(() => [])) || [];
    // **存活列表必须包含导线，不能只收器件。**
    //
    // 网络标签的父图元是导线。以前这里只收录器件，于是每个网络标签的父图元
    // 都不在列表里，被当成「删符号后残留的孤儿」全部关掉——
    // 实测连线后信号网络的标签可见数为 0，图上看不到任何网络名。
    // 电源和地网络不受影响，因为它们的网络名显示在电源符号（属于器件）上。
    const wires = (await eda.sch_PrimitiveWire.getAll().catch(() => [])) || [];
    const alive = new Set(comps.map(c => String(c.primitiveId || '')));
    for (const w of wires) alive.add(String(w.primitiveId || ''));
    // 图纸根节点也是合法的父图元：直接创建在网络标签层级的文字就挂在它下面
    alive.add('$$root');
    const attrs = (await eda.sch_PrimitiveAttribute.getAll().catch(() => [])) || [];
    const byParent = {};
    let orphans = 0;
    const toHide = [];

    for (const a of attrs) {
      const pid = String(a.parentPrimitiveId || '');
      const visible = a.valueVisible === true || a.keyVisible === true;
      if (!visible) continue;
      // 孤儿：父图元已不存在 → 一定关掉（它是删符号后的残留）
      if (!pid || !alive.has(pid)) {
        toHide.push(a.primitiveId);
        orphans++;
        continue;
      }
      const val = String(a.value || '').trim();
      if (!val) { toHide.push(a.primitiveId); continue; }
      const key = pid + '|' + val;
      if (byParent[key]) {
        toHide.push(a.primitiveId);   // 同父图元下已有同名可见文字 → 关掉
      } else {
        byParent[key] = true;
      }
    }

    let hidden = 0;
    for (const id of toHide) {
      ${checkBoundPage(ctx)}
      try {
        await eda.sch_PrimitiveAttribute.modify(id, { keyVisible: false, valueVisible: false });
        hidden++;
      } catch (e) {}
    }
    return { hidden, orphans };
  `;
  const r = await run<{ hidden: number; orphans: number }>(ctx, code);
  return r ?? { hidden: 0, orphans: 0 };
}

/**
 * 从引脚几何推出"引出到某方向再拐弯"的折线。
 * 官方要求端点精确等于引脚坐标，所以这里从引脚点起画。
 */
export function routeFromPin(
  pin: PinGeometry,
  target: { x: number; y: number },
): Array<[number, number]> {
  const start: [number, number] = [pin.x, pin.y];
  // 先沿引脚朝向往外走一小段，再 L 形接目标
  const stub = 10;
  const dir =
    pin.side === 'left' ? [-stub, 0] : pin.side === 'right' ? [stub, 0] : pin.side === 'top' ? [0, stub] : [0, -stub];
  const p1: [number, number] = [pin.x + dir[0]!, pin.y + dir[1]!];
  const p2: [number, number] = [target.x, p1[1]];
  const p3: [number, number] = [target.x, target.y];
  return [start, p1, p2, p3];
}

/**
 * 设置元件丝印（属性文字）位置，避免堆叠。
 *
 * 实测属性名：`Designator`（位号）、`Name`（器件名）、`Footprint`。
 * `SCH_SourcePrimitiveComponent.updateAttribute` 支持 `x`/`y`/`rotation`/`valueVisible`。
 *
 * 布局策略（这是"丝印不堆叠"的关键）：
 *  · **位号**放在元件正上方 —— 短（U1/C2），同行相邻也不会撞；
 *  · **器件名**默认隐藏 —— 长名字（如 `CAP_MLCC_X7R_100nF_10V_10%_SMD0402_ROHS`）
 *    无论怎么摆都会压到邻居，原理图惯例本来也只显示位号；
 *  · 需要时传 showName 打开，会放到元件下方左对齐。
 */
export async function layoutSilkscreen(
  ctx: LcedaContext,
  primitiveId: string,
  center: { x: number; y: number },
  opts: { showName?: boolean; halfHeight?: number; halfWidth?: number } = {},
): Promise<{ designator: boolean; name: boolean }> {
  const halfH = opts.halfHeight ?? 22;
  const halfW = opts.halfWidth ?? 32;
  const showName = opts.showName === true;

  const designatorY = center.y + halfH + 12;
  const nameY = center.y - halfH - 14;

  const code = `
    ${checkBoundPage(ctx)}
    const base = {
      projectId: ${JSON.stringify(ctx.projectId)},
      schematicName: ${JSON.stringify(ctx.schematicName)},
      pageName: ${JSON.stringify(ctx.pageName)},
      primitiveId: ${JSON.stringify(primitiveId)},
    };
    const out = { designator: false, name: false };
    try {
      await eda.sch_SourcePrimitiveComponent.updateAttribute({
        ...base, key: 'Designator',
        x: ${center.x - halfW}, y: ${designatorY}, rotation: 0, valueVisible: true
      });
      out.designator = true;
    } catch (e) {}
    try {
      await eda.sch_SourcePrimitiveComponent.updateAttribute({
        ...base, key: 'Name',
        x: ${center.x - halfW}, y: ${nameY}, rotation: 0,
        valueVisible: ${showName ? 'true' : 'false'}
      });
      out.name = ${showName ? 'true' : 'false'};
    } catch (e) {}
    return out;
  `;
  try {
    return await run<{ designator: boolean; name: boolean }>(ctx, code);
  } catch {
    return { designator: false, name: false };
  }
}
