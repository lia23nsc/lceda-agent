/**
 * 把本地库器件（library/parts/*.part.eprj3）导入编辑器工程库，
 * 让 A 路径也能用它。
 *
 * ⚠️ **当前版本（4.1.126）这个功能不可用 —— 已实测确认，不是实现问题。**
 *
 * 探索过程（2026-12-08）：
 *   1. `lib_LibrariesList` 有 checkProjectLibraryUuid = "project"（工程内嵌库存在）
 *   2. `lib_Symbol.create('project', name)` **成功**，返回 symbolUuid
 *   3. `lib_Symbol.getDocumentSource(uuid, lib)` **能读出完整源码**（341 字符）
 *   4. `lib_Symbol.updateDocumentSource(uuid, lib, 源码)` **恒返回 false**
 *      —— 连「把编辑器自己刚返回的源码原样写回」都返回 false，
 *      说明这个接口在本环境下不可用（疑似需扩展环境或更高版本）。
 *
 * 所以这条路走不通的结论是确定的：
 * **A 路径（驱动编辑器）只能用官方综合库器件；本地库器件要走 B 路径（wish build）。**
 *
 * 保留本实现的原因：接口是官方文档里写着的，将来版本修好后这里直接可用；
 * `splitPartDocs` 的切分逻辑（按 DOCHEAD 拆 SYMBOL/FOOTPRINT/DEVICE）也已验证正确。
 *
 * `importLocalPart` 在探测到 updateDocumentSource 不可用时会明确返回
 * `IMPORT_API_UNAVAILABLE`，并提示改走 B 路径 —— 不会假装成功。
 */

import { readFileSync } from 'node:fs';
import { invoke, locateCli } from '../lceda/cli.ts';
import { hasLocalPart, localPartPath, readLocalPart } from '../lib/partlib/local-lib.ts';

export type PartDoc = { type: 'SYMBOL' | 'FOOTPRINT' | 'DEVICE'; uuid: string; source: string };

/**
 * 把 `.part.eprj3` 拆成独立的文档记录流。
 *
 * 文件是「每行一条图元」的格式：`{type:"DOCHEAD",...}||{docType:"SYMBOL",uuid:...}|`
 * 跟着若干 `{type:"PIN",...}||{...}|`。DOCHEAD 出现即开启一个新文档。
 */
export function splitPartDocs(text: string): PartDoc[] {
  const docs: PartDoc[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const sep = line.indexOf('}||');
    if (sep < 0) continue;
    let head: { type?: string };
    let body: { docType?: string; uuid?: string };
    try {
      head = JSON.parse(line.slice(0, sep + 1));
      body = JSON.parse(line.slice(sep + 3).replace(/\|$/, ''));
    } catch {
      continue; // 单行坏了就跳过，不影响其余
    }
    if (head.type === 'DOCHEAD') {
      const t = String(body.docType ?? '');
      if (t === 'SYMBOL' || t === 'FOOTPRINT' || t === 'DEVICE') {
        docs.push({ type: t, uuid: String(body.uuid ?? ''), source: line });
      }
    } else if (docs.length > 0) {
      docs[docs.length - 1]!.source += `\n${line}`;
    }
  }
  return docs;
}

export type ImportResult = {
  lcsc: string;
  title: string;
  /** 导入后编辑器库里的器件名（eda_place/eda_replace 用它） */
  deviceName: string;
  libraryUuid: string;
  symbolUuid: string;
  footprintUuid: string;
  deviceUuid: string;
  /** 复用了已存在的同名器件 */
  reused: boolean;
  warnings: string[];
};

/**
 * 把本地库器件导入工程库。
 *
 * @param sessionId 编辑器 session
 * @param lcsc      C 码
 * @param libraryUuid 目标库，默认 'project'（工程内嵌库，随工程走）
 */
export async function importLocalPart(
  sessionId: string,
  lcsc: string,
  libraryUuid = 'project',
): Promise<{ ok: true; data: ImportResult } | { ok: false; error: { code: string; message: string; fixHint?: string } }> {
  const code = (lcsc ?? '').trim().toUpperCase();
  const found = locateCli();
  if (!found.path) {
    return { ok: false, error: { code: 'NO_CLI', message: found.error ?? '找不到嘉立创EDA CLI' } };
  }
  const path = localPartPath(code);
  if (!hasLocalPart(code)) {
    return {
      ok: false,
      error: {
        code: 'PART_NOT_IN_LOCAL_LIB',
        message: `本地库没有 ${code}（${path} 不存在）`,
        fixHint: '先构建这个器件的三件套：wish_gen_parts 或 wish_build 的自动构建步骤',
      },
    };
  }

  const lp = readLocalPart(code);
  const title = lp?.title ?? code;
  const docs = splitPartDocs(readFileSync(path, 'utf-8'));
  const sym = docs.find((d) => d.type === 'SYMBOL');
  const fp = docs.find((d) => d.type === 'FOOTPRINT');
  const dev = docs.find((d) => d.type === 'DEVICE');
  if (!sym || !fp) {
    return {
      ok: false,
      error: {
        code: 'PART_DOC_INCOMPLETE',
        message: `${code} 的 .part.eprj3 缺少 ${!sym ? 'SYMBOL' : ''}${!fp ? ' FOOTPRINT' : ''} 文档`,
        fixHint: '重建这个器件；只有 SYMBOL+FOOTPRINT 齐全才能导入',
      },
    };
  }

  // 器件名在库内必须唯一 —— 用 C 码做后缀避免和官方库重名
  const deviceName = `${title}_${code}`;
  const warnings: string[] = [];

  const r = await invoke<{
    ok: boolean;
    err?: string;
    reused?: boolean;
    symbolUuid?: string;
    footprintUuid?: string;
    deviceUuid?: string;
    diag?: string;
  }>(
    sessionId,
    `
    const lib = ${JSON.stringify(libraryUuid)};
    const name = ${JSON.stringify(deviceName)};
    const symSrc = ${JSON.stringify(sym.source)};
    const fpSrc = ${JSON.stringify(fp.source)};

    /**
     * **必须把 DOCHEAD 换成目标文档自己的**。
     *
     * 记录流每行是 \`{图元头}||{图元体}|\`，第一行 DOCHEAD 的 body 里带
     * uuid / client / version —— 这三个是**文档身份**。
     * 直接注入本地库文件的原件（uuid 是本地库那个、client 是构建时的）
     * 会让 updateDocumentSource 返回 false 而**不报错**（实测踩过）。
     *
     * 做法：先读出编辑器自己新建的空文档的 DOCHEAD，取它的 client/version，
     * 把注入流的 DOCHEAD 换成「目标 uuid + 编辑器的 client/version」，
     * 图元部分原样保留。
     */
    const rebind = (src, targetUuid, templateHead) => {
      const lines = String(src || '').split('\\n').filter(l => l.trim());
      if (lines.length === 0) return { src: '', err: '空记录流' };
      const out = [];
      let tplBody = null;
      try {
        const tsep = templateHead.indexOf('}||');
        tplBody = JSON.parse(templateHead.slice(tsep + 3).replace(/\\|$/, ''));
      } catch (e) {}
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const sep = line.indexOf('}||');
        if (sep < 0) { out.push(line); continue; }
        let head = null, body = null;
        try {
          head = JSON.parse(line.slice(0, sep + 1));
          body = JSON.parse(line.slice(sep + 3).replace(/\\|$/, ''));
        } catch (e) { out.push(line); continue; }
        if (head.type === 'DOCHEAD') {
          // 换成目标文档身份，保留编辑器要求的 client/version
          body.uuid = targetUuid;
          if (tplBody) {
            if (tplBody.client) body.client = tplBody.client;
            if (tplBody.version) body.version = tplBody.version;
            if (tplBody.editVersion) body.editVersion = tplBody.editVersion;
            body.updateTime = Date.now();
          }
          out.push(JSON.stringify(head) + '||' + JSON.stringify(body) + '|');
        } else {
          out.push(line);
        }
      }
      return { src: out.join('\\n'), err: null };
    };

    try {
      // 已经导入过就直接复用（幂等）
      const existing = await eda.lib_Device.search(lib, name).catch(() => []);
      if (Array.isArray(existing) && existing.length > 0) {
        const d = existing[0];
        const assoc = (d && (d.association || d.associations)) || {};
        return {
          ok: true, reused: true,
          symbolUuid: String(assoc.symbolUuid || d.symbolUuid || ''),
          footprintUuid: String(assoc.footprintUuid || d.footprintUuid || ''),
          deviceUuid: String(d.uuid || d.deviceUuid || ''),
        };
      }

      // --- 符号 ---
      const symUuid = String(await eda.lib_Symbol.create(lib, name + '_SYM'));
      const symTpl = String((await eda.lib_Symbol.getDocumentSource(symUuid, lib)) || '');
      const symHead = symTpl.split('\\n')[0] || '';
      const symReb = rebind(symSrc, symUuid, symHead);
      if (symReb.err) return { ok: false, err: '符号记录流异常：' + symReb.err };
      const symOk = await eda.lib_Symbol.updateDocumentSource(symUuid, lib, symReb.src);
      if (symOk === false) return { ok: false, err: '符号源码写入被拒绝（updateDocumentSource 返回 false）' };

      // --- 封装 ---
      const fpUuid = String(await eda.lib_Footprint.create(lib, name + '_FP'));
      const fpTpl = String((await eda.lib_Footprint.getDocumentSource(fpUuid, lib)) || '');
      const fpHead = fpTpl.split('\\n')[0] || '';
      const fpReb = rebind(fpSrc, fpUuid, fpHead);
      if (fpReb.err) return { ok: false, err: '封装记录流异常：' + fpReb.err };
      const fpOk = await eda.lib_Footprint.updateDocumentSource(fpUuid, lib, fpReb.src);
      if (fpOk === false) return { ok: false, err: '封装源码写入被拒绝（updateDocumentSource 返回 false）' };

      // --- 器件（绑定符号与封装）---
      const devUuid = String(await eda.lib_Device.create(lib, name, {
        symbolUuid: symUuid,
        footprintUuid: fpUuid,
      }));
      if (!devUuid || devUuid === 'undefined') return { ok: false, err: '器件创建没返回 UUID' };

      return { ok: true, reused: false, symbolUuid: symUuid, footprintUuid: fpUuid, deviceUuid: devUuid };
    } catch (e) {
      return { ok: false, err: String(e && e.message ? e.message : JSON.stringify(e)).slice(0, 300) };
    }
  `,
    { cliPath: found.path, timeoutMs: 180_000 },
  );

  const v = r.value;
  if (!r.ok || !v?.ok) {
    const msg = v?.err ?? JSON.stringify(r.error).slice(0, 250);
    // 把「接口不可用」和「别的失败」分开报，避免使用者以为是参数问题反复试
    const apiDead = /updateDocumentSource 返回 false/.test(String(msg));
    return {
      ok: false,
      error: {
        code: apiDead ? 'IMPORT_API_UNAVAILABLE' : 'IMPORT_FAILED',
        message: msg,
        fixHint: apiDead
          ? '**这不是你的参数问题**：实测 4.1.126 里 lib_Symbol.updateDocumentSource 恒返回 false，' +
            '连「编辑器自己返回的源码原样写回」都失败。本地库器件暂时只能走 `wish build`（B 路径），' +
            'A 路径请用官方综合库里的等效器件（eda_search 搜规格）'
          : '库导入失败。检查目标库是否存在（默认工程库 "project"），或先 eda_project 让工程就绪',
      },
    };
  }

  if (!v.deviceUuid) warnings.push('拿不到器件 UUID —— 导入可能不完整');
  if (v.reused) warnings.push('该器件之前已导入，本次复用');
  if (!dev) warnings.push('源文件没有 DEVICE 文档，器件属性（如参数）可能不全');

  return {
    ok: true,
    data: {
      lcsc: code,
      title,
      deviceName,
      libraryUuid,
      symbolUuid: v.symbolUuid ?? '',
      footprintUuid: v.footprintUuid ?? '',
      deviceUuid: v.deviceUuid ?? '',
      reused: v.reused === true,
      warnings,
    },
  };
}
