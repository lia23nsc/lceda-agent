/**
 * 自动保存与回滚：内容寻址快照存储。
 *
 * 为什么不用 git：
 *  · 工程目录可能不在 repo 里，也不该强制用户装 git；
 *  · 需要"每次生成/改版自动存档"而不是"用户记得 commit"；
 *  · 内容寻址天然去重：改一个文件不会让快照体积翻倍。
 *
 * 为什么不用全量复制：
 *  · 产物、库快照、日志加起来会很快膨胀；
 *  · 回滚需要的是"某个时刻的完整视图"，而不是"某一堆文件"。
 *
 * 存储布局：
 *   .wish/objects/<aa>/<sha256>      文件内容（按前 2 位分桶，避免单目录过大）
 *   .wish/snapshots/<0001>.json      每个版本的清单：path → sha256
 *   .wish/HEAD                       当前版本号
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

export type SnapshotMeta = {
  rev: number;
  at: string;
  reason: string;
  parent: number | null;
  /** 相对路径（统一 / 分隔） → sha256 */
  files: Record<string, string>;
  totalBytes: number;
};

export type DiffResult = {
  added: string[];
  changed: string[];
  removed: string[];
};

/** 不纳入快照的路径（自身存储、依赖、临时目录） */
const IGNORE_PREFIXES = ['.wish/objects', '.wish/snapshots', '.wish/HEAD', 'node_modules', '.git'];

/** 单文件上限：超过则不纳入快照（避免把大二进制塞进库） */
const MAX_FILE_BYTES = 16 * 1024 * 1024;

function norm(p: string): string {
  return p.split(sep).join('/');
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export class SnapshotStore {
  readonly root: string;
  private readonly wishDir: string;

  constructor(projectDir: string) {
    this.root = projectDir;
    this.wishDir = join(projectDir, '.wish');
  }

  private get objectsDir(): string {
    return join(this.wishDir, 'objects');
  }

  private get snapsDir(): string {
    return join(this.wishDir, 'snapshots');
  }

  private get headFile(): string {
    return join(this.wishDir, 'HEAD');
  }

  private objectPath(hash: string): string {
    return join(this.objectsDir, hash.slice(0, 2), hash);
  }

  private metaPath(rev: number): string {
    return join(this.snapsDir, `${String(rev).padStart(4, '0')}.json`);
  }

  /** 递归收集受控文件（返回相对路径 → 绝对路径） */
  private collect(): Map<string, string> {
    const out = new Map<string, string>();
    const walk = (dir: string): void => {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of entries) {
        const abs = join(dir, name);
        const rel = norm(relative(this.root, abs));
        if (IGNORE_PREFIXES.some((p) => rel === p || rel.startsWith(p + '/'))) continue;
        let st;
        try {
          st = statSync(abs);
        } catch {
          continue;
        }
        if (st.isDirectory()) walk(abs);
        else if (st.isFile() && st.size <= MAX_FILE_BYTES) out.set(rel, abs);
      }
    };
    walk(this.root);
    return out;
  }

  /** 当前所有快照 */
  list(): SnapshotMeta[] {
    if (!existsSync(this.snapsDir)) return [];
    return readdirSync(this.snapsDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(join(this.snapsDir, f), 'utf-8')) as SnapshotMeta)
      .sort((a, b) => a.rev - b.rev);
  }

  head(): number {
    if (!existsSync(this.headFile)) return 0;
    const n = Number(readFileSync(this.headFile, 'utf-8').trim());
    return Number.isFinite(n) ? n : 0;
  }

  private setHead(rev: number): void {
    mkdirSync(this.wishDir, { recursive: true });
    writeFileSync(this.headFile, String(rev), 'utf-8');
  }

  /**
   * 提交一个快照。
   * 若与上一个快照内容完全一致则跳过（不产生空版本）——避免"每跑一次就多一个 rev"的噪声。
   */
  commit(reason: string): SnapshotMeta | null {
    mkdirSync(this.objectsDir, { recursive: true });
    mkdirSync(this.snapsDir, { recursive: true });

    const files: Record<string, string> = {};
    let totalBytes = 0;

    for (const [rel, abs] of this.collect()) {
      const buf = readFileSync(abs);
      const hash = sha256(buf);
      const objPath = this.objectPath(hash);
      if (!existsSync(objPath)) {
        mkdirSync(dirname(objPath), { recursive: true });
        writeFileSync(objPath, buf);
      }
      files[rel] = hash;
      totalBytes += buf.length;
    }

    const existing = this.list();
    const last = existing.at(-1) ?? null;

    if (last && JSON.stringify(last.files) === JSON.stringify(files)) {
      return null; // 内容未变
    }

    const rev = (last?.rev ?? 0) + 1;
    const meta: SnapshotMeta = {
      rev,
      at: new Date().toISOString(),
      reason,
      parent: last?.rev ?? null,
      files,
      totalBytes,
    };
    writeFileSync(this.metaPath(rev), JSON.stringify(meta, null, 2), 'utf-8');
    this.setHead(rev);
    return meta;
  }

  /**
   * 回滚到指定版本。
   * 会删除当前目录中「该版本里不存在」的受控文件——这是"回到那一刻"的语义。
   */
  restore(rev: number): { restored: number; removed: number } {
    const meta = this.list().find((m) => m.rev === rev);
    if (!meta) throw new Error(`快照不存在：rev ${rev}`);

    // 先删除不在目标版本里的文件
    let removed = 0;
    for (const [rel] of this.collect()) {
      if (!(rel in meta.files)) {
        try {
          unlinkSync(join(this.root, rel));
          removed++;
        } catch {
          // 忽略删除失败（可能被占用）
        }
      }
    }

    // 再写回目标版本的文件
    let restored = 0;
    for (const [rel, hash] of Object.entries(meta.files)) {
      const objPath = this.objectPath(hash);
      if (!existsSync(objPath)) throw new Error(`对象缺失，无法回滚：${rel} (${hash.slice(0, 12)})`);
      const abs = join(this.root, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, readFileSync(objPath));
      restored++;
    }

    this.setHead(rev);
    return { restored, removed };
  }

  /** 比较两个快照 */
  diff(a: number, b: number): DiffResult {
    const snaps = this.list();
    const A = snaps.find((s) => s.rev === a);
    const B = snaps.find((s) => s.rev === b);
    if (!A) throw new Error(`快照不存在：rev ${a}`);
    if (!B) throw new Error(`快照不存在：rev ${b}`);

    const added: string[] = [];
    const changed: string[] = [];
    const removed: string[] = [];
    for (const k of Object.keys(B.files)) {
      if (!(k in A.files)) added.push(k);
      else if (A.files[k] !== B.files[k]) changed.push(k);
    }
    for (const k of Object.keys(A.files)) {
      if (!(k in B.files)) removed.push(k);
    }
    return { added: added.sort(), changed: changed.sort(), removed: removed.sort() };
  }

  /** 只保留最近 keep 个快照（内容对象按引用回收） */
  gc(keep = 20): { removedSnapshots: number; removedObjects: number } {
    const snaps = this.list();
    if (snaps.length <= keep) return { removedSnapshots: 0, removedObjects: 0 };

    const drop = snaps.slice(0, snaps.length - keep);
    for (const s of drop) {
      try {
        rmSync(this.metaPath(s.rev));
      } catch {
        // ignore
      }
    }

    // 重建存活对象的引用集合
    const live = new Set<string>();
    for (const s of this.list()) for (const h of Object.values(s.files)) live.add(h);

    let removedObjects = 0;
    if (existsSync(this.objectsDir)) {
      for (const bucket of readdirSync(this.objectsDir)) {
        const bucketDir = join(this.objectsDir, bucket);
        let entries: string[] = [];
        try {
          entries = readdirSync(bucketDir);
        } catch {
          continue;
        }
        for (const hash of entries) {
          if (!live.has(hash)) {
            try {
              unlinkSync(join(bucketDir, hash));
              removedObjects++;
            } catch {
              // ignore
            }
          }
        }
        try {
          if (readdirSync(bucketDir).length === 0) rmSync(bucketDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }

    return { removedSnapshots: drop.length, removedObjects };
  }

  /** 快照库体积 */
  size(): { snapshots: number; objects: number; bytes: number } {
    let bytes = 0;
    let objects = 0;
    if (existsSync(this.objectsDir)) {
      for (const bucket of readdirSync(this.objectsDir)) {
        const bucketDir = join(this.objectsDir, bucket);
        let entries: string[] = [];
        try {
          entries = readdirSync(bucketDir);
        } catch {
          continue;
        }
        for (const hash of entries) {
          try {
            bytes += statSync(join(bucketDir, hash)).size;
            objects++;
          } catch {
            // ignore
          }
        }
      }
    }
    return { snapshots: this.list().length, objects, bytes };
  }
}
