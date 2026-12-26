import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { redactSecrets } from "./privacy.js";

export type LogEntry = {
  id: string;
  at: number;
  ms: number;
  ok: boolean;
  model: string;
  aspect: string;
  resolution?: "1k" | "2k" | "mixed";
  n?: number;
  prompt: string;
  kind?: "generate" | "edit" | "chat";
  error?: string;
  account?: string;
  format?: string;
  bytes?: number;
  attempts?: { account: string; result: string; ms: number }[];
};

const MAX_ENTRIES = 5000;
const BATCH_SIZE = 256;
const BATCH_CHARS = 128 * 1024;

// A short trim()/slice() can otherwise pin the entire request or error string
// for the lifetime of a log entry. Preserve even unpaired UTF-16 code units.
function detached(text: string) {
  return Buffer.from(text, "utf16le").toString("utf16le");
}

// Read from the end so startup cost depends on the visible history, not the
// age of the service. Reassemble bytes before decoding split UTF-8 characters.
function readTail(fd: number) {
  const items: LogEntry[] = [];
  const fragments: Buffer[] = [];
  let position = fs.fstatSync(fd).size;
  while (position > 0 && items.length < MAX_ENTRIES) {
    const block = Buffer.allocUnsafe(Math.min(128 * 1024, position));
    position -= block.length;
    if (fs.readSync(fd, block, 0, block.length, position) !== block.length) break;
    let end = block.length;
    while (end > 0 && items.length < MAX_ENTRIES) {
      const newline = block.lastIndexOf(10, end - 1);
      const part = block.subarray(newline + 1, end);
      if (newline < 0 && position > 0) {
        fragments.push(part);
        break;
      }
      end = newline;
      const line = fragments.length ? Buffer.concat([part, ...fragments.reverse()]) : part;
      fragments.length = 0;
      if (!line.length) continue;
      try {
        const item = JSON.parse(line.toString());
        if (item) items.push(item);
      } catch { /* skip malformed or partially written records */ }
    }
  }
  return items.reverse();
}

export class LogStore {
  private items: LogEntry[] = [];
  private seq = 0;
  private writes = Promise.resolve();
  private pending?: { items: LogEntry[]; chars: number };
  private needsNewline = false;

  load() {
    const file = path.resolve(config.logsFile);
    try {
      const fd = fs.openSync(file, "r");
      try {
        const size = fs.fstatSync(fd).size;
        const lastByte = Buffer.alloc(1);
        if (size) fs.readSync(fd, lastByte, 0, 1, size - 1);
        this.needsNewline = size > 0 && lastByte[0] !== 10;
        this.items = readTail(fd);
      } finally {
        fs.closeSync(fd);
      }
      const last = this.items[this.items.length - 1];
      if (last) this.seq = parseInt(String(last.id).split("-")[1], 36) || 0;
    } catch {
      /* a broken log file must not stop the service */
    }
  }

  add(entry: Omit<LogEntry, "id">) {
    const item: LogEntry = { id: Date.now().toString(36) + "-" + (++this.seq).toString(36), ...entry };
    item.prompt = detached(item.prompt);
    if (item.error) item.error = detached(redactSecrets(item.error));
    this.items.push(item);
    if (this.items.length > MAX_ENTRIES) this.items.splice(0, this.items.length - MAX_ENTRIES);
    if (!this.pending) {
      const batch = this.pending = { items: [] as LogEntry[], chars: 0 };
      this.enqueue(async (file) => {
        if (this.pending === batch) this.pending = undefined;
        const lines = batch.items.map((x) => JSON.stringify(x)).join("\n");
        await fs.promises.appendFile(file, (this.needsNewline ? "\n" : "") + lines + "\n");
        this.needsNewline = false;
      });
    }
    this.pending.items.push(item);
    this.pending.chars += item.prompt.length + item.model.length + (item.error?.length ?? 0);
    if (this.pending.items.length >= BATCH_SIZE || this.pending.chars >= BATCH_CHARS) this.pending = undefined;
    return item;
  }

  page(page: number, size: number) {
    const perPage = Math.min(100, Math.max(1, size || 20));
    const total = this.items.length;
    const pages = Math.max(1, Math.ceil(total / perPage));
    const p = Math.min(Math.max(1, page || 1), pages);
    const end = total - (p - 1) * perPage;
    const start = Math.max(0, end - perPage);
    return { items: this.items.slice(start, end).reverse(), page: p, pages, total };
  }

  remove(ids: string[]) {
    const set = new Set(ids);
    const before = this.items.length;
    this.items = this.items.filter((i) => !set.has(i.id));
    const removed = before - this.items.length;
    if (removed) this.rewrite();
    return removed;
  }

  clear() {
    this.items = [];
    this.rewrite();
  }

  /** Remove logs older than LOG_RETENTION_DAYS (0 = keep forever). */
  pruneExpired(now = Date.now()): number {
    const days = config.logRetentionDays;
    if (!days || days <= 0) return 0;
    const cutoff = now - days * 86_400_000;
    const before = this.items.length;
    this.items = this.items.filter((item) => item.at >= cutoff);
    const removed = before - this.items.length;
    if (removed > 0) this.rewrite();
    return removed;
  }

  /** Request counters & per-model breakdown for the Overview dashboard. */
  summary(now = Date.now()) {
    const dayAgo = now - 86_400_000;
    let ok = 0;
    let fail = 0;
    let last24h = 0;
    let ok24h = 0;
    let msSum = 0;
    const byModel: Record<string, { total: number; ok: number; fail: number }> = {};
    const byKind: Record<string, number> = {};
    for (const item of this.items) {
      if (item.ok) {
        ok++;
        msSum += item.ms || 0;
      } else {
        fail++;
      }
      if (item.at >= dayAgo) {
        last24h++;
        if (item.ok) ok24h++;
      }
      const m = (byModel[item.model] ??= { total: 0, ok: 0, fail: 0 });
      m.total++;
      if (item.ok) m.ok++;
      else m.fail++;
      const k = item.kind || "generate";
      byKind[k] = (byKind[k] || 0) + 1;
    }
    return {
      total: this.items.length,
      ok,
      fail,
      last24h,
      ok24h,
      avgMs: ok ? Math.round(msSum / ok) : 0,
      byModel,
      byKind,
    };
  }

  private rewrite() {
    // Later appends must run after the snapshot replaces the file.
    this.pending = undefined;
    const snapshot = this.items.slice();
    this.enqueue(async (file) => {
      const tmp = file + ".tmp";
      function* lines() {
        for (const item of snapshot) yield JSON.stringify(item) + "\n";
      }
      await fs.promises.writeFile(tmp, lines());
      await fs.promises.rename(tmp, file);
      this.needsNewline = false;
    });
  }

  private enqueue(write: (file: string) => Promise<void>) {
    const file = path.resolve(config.logsFile);
    this.writes = this.writes.then(async () => {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await this.rotateIfTooLarge(file);
      await write(file);
    }).catch(() => {
      this.pending = undefined;
      this.needsNewline = true;
    });
  }

  /** Keep disk logs bounded for 24/7 VPS deployments. */
  private async rotateIfTooLarge(file: string) {
    try {
      const st = await fs.promises.stat(file);
      if (st.size < config.logMaxBytes) return;
      const backup = file + ".1";
      await fs.promises.unlink(backup).catch(() => {});
      await fs.promises.rename(file, backup);
      this.needsNewline = false;
    } catch {
      /* file may not exist yet */
    }
  }

  flush() {
    return this.writes;
  }
}

export const logStore = new LogStore();
