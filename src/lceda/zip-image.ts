/**
 * 最小 ZIP 读取器：从 zip 里取出第一个 PNG/JPEG。
 *
 * 为什么需要：嘉立创的 `sch_ManufactureData.getPngFile` 在工程有多个图页时
 * 返回的不是单个 PNG，而是一个 zip（实测文件头是 `504b0304`）。
 * 直接当 PNG 存盘会得到一个打不开的文件。
 */

import { inflateRawSync } from 'node:zlib';

export type ZipEntryInfo = {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  offset: number;
};

/** 列出 zip 内的条目（只解析中央目录） */
export function listZipEntries(buf: Buffer): ZipEntryInfo[] {
  // 找 EOCD (0x06054b50)，从尾部向前扫
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 65558; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return [];

  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries: ZipEntryInfo[] = [];

  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf-8');
    entries.push({ name, method, compressedSize, uncompressedSize, offset: localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** 读取一个 zip 条目的原始内容 */
export function readZipEntry(buf: Buffer, entry: ZipEntryInfo): Buffer | null {
  const p = entry.offset;
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== 0x04034b50) return null;
  const nameLen = buf.readUInt16LE(p + 26);
  const extraLen = buf.readUInt16LE(p + 28);
  const dataStart = p + 30 + nameLen + extraLen;

  // method 0 = store，8 = deflate
  if (entry.compressedSize === 0) {
    // 有些写入器把大小放在 data descriptor 里，这里退化为"到下一个签名为止"
    const nextSig = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), dataStart);
    const end = nextSig > 0 ? nextSig : buf.length;
    return buf.subarray(dataStart, end);
  }

  const data = buf.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0) return data;
  if (entry.method === 8) {
    try {
      return inflateRawSync(data);
    } catch {
      return null;
    }
  }
  return null;
}

const IMAGE_MAGIC: Array<{ name: string; check: (b: Buffer) => boolean }> = [
  { name: 'png', check: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { name: 'jpg', check: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 },
  { name: 'webp', check: (b) => b.length > 12 && b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP' },
];

export function sniffImage(buf: Buffer): string | null {
  for (const m of IMAGE_MAGIC) if (m.check(buf)) return m.name;
  return null;
}

export type ExtractResult = {
  image: Buffer | null;
  format: string | null;
  source: 'direct' | 'zip';
  entries?: string[];
  error?: string;
};

/**
 * 从导出数据里取图片：
 *  · 直接是图片 → 原样返回；
 *  · 是 zip → 取其中图片条目（可用 prefer 指定优先匹配的条目名片段）；
 *  · 两者都不是 → 返回错误说明。
 */
export function extractImage(buf: Buffer, prefer?: string): ExtractResult {
  const direct = sniffImage(buf);
  if (direct) return { image: buf, format: direct, source: 'direct' };

  if (buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50) {
    const entries = listZipEntries(buf);
    const names = entries.map((e) => e.name);

    // 优先匹配偏好条目（如页名 P2），否则取第一个图片
    const ordered = prefer
      ? [...entries].sort((a, b) => {
          const am = a.name.includes(prefer) ? 0 : 1;
          const bm = b.name.includes(prefer) ? 0 : 1;
          return am - bm;
        })
      : entries;

    for (const e of ordered) {
      const data = readZipEntry(buf, e);
      if (!data) continue;
      const fmt = sniffImage(data);
      if (fmt) {
        return {
          image: data,
          format: fmt,
          source: 'zip',
          entries: names,
          picked: e.name,
        };
      }
    }
    return { image: null, format: null, source: 'zip', entries: names, error: 'zip 里没有图片文件' };
  }

  return {
    image: null,
    format: null,
    source: 'direct',
    error: `既不是图片也不是 zip（前 4 字节 ${buf.subarray(0, 4).toString('hex')}）`,
  };
}
