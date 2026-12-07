/**
 * 打包成嘉立创EDA 专业版能导入的工程归档（`.epro2`）。
 *
 * 实测结构（本机三个真实工程都是这样）：
 *   xxx.epro2 (zip)
 *   ├─ project2.json          { title, cbb_project, editorVersion, introduction, description, custom_tags }
 *   └─ xxx.epru               记录流（多段 DOCHEAD）
 *
 * 为什么自己写 zip：Node 没有内置 zip 写入，引第三方库会破坏"零运行时依赖"。
 * 这里只实现 **store（不压缩）** 模式——工程文件本来就小，压缩收益不值得引入依赖。
 */

import { writeFileSync } from 'node:fs';

// ---------------------------------------------------------------------------
// 最小 ZIP writer（store 模式）
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

type ZipEntry = { name: string; data: Buffer };

/** 生成一个 ZIP（store，无压缩） */
export function buildZip(entries: ZipEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  // DOS 时间：用固定值，保证同样输入产出同样的字节（可复现）
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (12 << 5) | 5;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf-8');
    const crc = crc32(e.data);
    const size = e.data.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // 签名
    local.writeUInt16LE(20, 4); // 版本
    local.writeUInt16LE(0x0800, 6); // 标志：UTF-8 文件名
    local.writeUInt16LE(0, 8); // 压缩方式：store
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    chunks.push(local, nameBuf, e.data);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(dosTime, 12);
    cen.writeUInt16LE(dosDate, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(size, 20);
    cen.writeUInt32LE(size, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38);
    cen.writeUInt32LE(offset, 42);

    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + size;
  }

  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, centralBuf, end]);
}

// ---------------------------------------------------------------------------
// epro2 打包
// ---------------------------------------------------------------------------

export type Epro2Options = {
  title: string;
  /** 记录流文本（多段 DOCHEAD） */
  epru: string;
  editorVersion?: string;
  introduction?: string;
  description?: string;
  customTags?: string;
};

/** 生成 project2.json 的内容（与真实工程字段一致） */
export function buildProject2Json(opts: Epro2Options): string {
  return JSON.stringify(
    {
      title: opts.title,
      cbb_project: false,
      editorVersion: opts.editorVersion ?? '4.1.78',
      introduction: opts.introduction ?? '',
      description: opts.description ?? '',
      custom_tags: opts.customTags ?? '',
    },
    null,
    2,
  );
}

export type Epro2Result = {
  buffer: Buffer;
  fileName: string;
  bytes: number;
  entries: string[];
};

/** 生成 .epro2 归档 */
export function buildEpro2(opts: Epro2Options): Epro2Result {
  const safe = opts.title.replace(/[\\/:*?"<>|]/g, '_').trim() || 'project';
  const epruName = `${safe}.epru`;
  const entries: ZipEntry[] = [
    { name: 'project2.json', data: Buffer.from(buildProject2Json(opts), 'utf-8') },
    { name: epruName, data: Buffer.from(opts.epru, 'utf-8') },
  ];
  const buffer = buildZip(entries);
  return {
    buffer,
    fileName: `${safe}.epro2`,
    bytes: buffer.length,
    entries: entries.map((e) => e.name),
  };
}

export function writeEpro2(path: string, opts: Epro2Options): Epro2Result {
  const r = buildEpro2(opts);
  writeFileSync(path, r.buffer);
  return r;
}
