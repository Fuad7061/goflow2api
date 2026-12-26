import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { maskProxyUrl, redactSecrets } from "./privacy.js";

export type CookieRecord = {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
};

export type AccountState =
  | "ready"
  | "busy"
  | "cooling"
  | "auth_required"
  | "verify_required"
  | "disabled";

export type Account = {
  id: string;
  email?: string;
  proxy?: string;
  notes?: string;
  tags?: string[];
  priority?: number;
  dailyQuotaLimit?: number;
  cookies: CookieRecord[];
  disabled?: boolean;
  lastCookieRefreshAt?: number;
  lastCookieRefreshResult?: "success" | "auth_required" | "error";
};

export type AccountRuntime = {
  cooldownUntil: Partial<Record<string, number>>;
  lastUsed: number;
  authFailed?: boolean;
  verifyRequired?: boolean;
  verifyReason?: string;
  consecutiveFailures: number;
  dailyUsed: number;
  dailyDay: string;
  success: number;
  failure: number;
  lastError?: string;
  lastSuccessAt?: number;
  lastFailureAt?: number;
};

export type CookieHealth = {
  count: number;
  hasOsid: boolean;
  hasSecureOsid: boolean;
  hasLsid: boolean;
  hasPsidts: boolean;
  expiringSoon: number;
  healthy: boolean;
};

function writeAtomic(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

export function analyzeCookieHealth(cookies: CookieRecord[]): CookieHealth {
  const nowSec = Date.now() / 1000;
  const names = new Set(cookies.map((c) => c.name));
  const hasOsid = names.has("OSID");
  const hasSecureOsid = names.has("__Secure-OSID");
  const hasLsid = names.has("LSID");
  const hasPsidts = names.has("__Secure-1PSIDTS") || names.has("__Secure-3PSIDTS");
  let expiringSoon = 0;
  for (const c of cookies) {
    if (c.expires && c.expires > 0 && c.expires - nowSec < 3600) {
      expiringSoon++;
    }
  }
  const hasSession = hasOsid || hasSecureOsid || names.has("SAPISID") || names.has("__Secure-1PSID");
  return {
    count: cookies.length,
    hasOsid,
    hasSecureOsid,
    hasLsid,
    hasPsidts,
    expiringSoon,
    healthy: cookies.length > 0 && hasSession,
  };
}

/** Turn a raw "Cookie: a=1; b=2" header into records; flow needs its own OSID. */
export function parseCookieHeader(text: string): CookieRecord[] {
  const raw = String(text || "").replace(/^\s*cookie\s*:/i, "").trim();
  const out: CookieRecord[] = [];
  for (const part of raw.split(/;\s*/)) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name || !value) continue;
    const domain =
      name === "OSID" || name === "__Secure-OSID"
        ? "flow.google.com"
        : name === "LSID"
          ? "accounts.google.com"
          : ".google.com";
    out.push({ name, value, domain, path: "/" });
  }
  return out;
}

function normalizeCookies(raw: unknown): CookieRecord[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((c: any) => c && typeof c.name === "string" && typeof c.value === "string")
      .map((c: any) => ({
        name: c.name,
        value: c.value,
        domain: String(c.domain || ".google.com"),
        path: String(c.path || "/"),
        ...(Number(c.expires) > 0 ? { expires: Number(c.expires) } : {}),
        ...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
        ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
        ...(c.sameSite === "Strict" || c.sameSite === "Lax" || c.sameSite === "None"
          ? { sameSite: c.sameSite }
          : {}),
      }));
  }
  if (raw && typeof raw === "object") {
    return Object.entries(raw as Record<string, string>)
      .filter(([k, v]) => k && typeof v === "string")
      .map(([name, value]) => ({ name, value, domain: ".google.com", path: "/" }));
  }
  return [];
}

function domainMatches(domain: string, host: string): boolean {
  const d = domain.replace(/^\./, "");
  return host === d || host.endsWith("." + d);
}

function pathMatches(cookiePath: string, requestPath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}

/** Build a host/path-scoped Cookie header; Flow has host-specific OSID cookies. */
export function cookieHeader(cookies: CookieRecord[], host: string, requestPath = "/"): string {
  const now = Date.now() / 1000;
  return cookies
    .filter(
      (c) =>
        c.name &&
        c.value &&
        domainMatches(c.domain, host) &&
        (!c.expires || c.expires <= 0 || c.expires > now) &&
        pathMatches(c.path || "/", requestPath)
    )
    .sort((a, b) => (b.path || "/").length - (a.path || "/").length)
    .map((c) => c.name + "=" + c.value)
    .join("; ");
}

type ParsedSetCookie = CookieRecord & { remove: boolean };

function parseSetCookie(line: string, responseUrl: string): ParsedSetCookie | null {
  const parts = line.split(";");
  const first = parts[0] || "";
  const eq = first.indexOf("=");
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  let domain = new URL(responseUrl).hostname.toLowerCase();
  let cookiePath = "/";
  let remove = false;
  let expires: number | undefined;
  let secure = false;
  let httpOnly = false;
  let sameSite: CookieRecord["sameSite"];
  let maxAge: number | undefined;
  for (const attr of parts.slice(1)) {
    const i = attr.indexOf("=");
    const key = (i >= 0 ? attr.slice(0, i) : attr).trim().toLowerCase();
    const v = i >= 0 ? attr.slice(i + 1).trim() : "";
    if (key === "domain" && v) domain = v.startsWith(".") ? v.toLowerCase() : `.${v.toLowerCase()}`;
    else if (key === "path" && v) cookiePath = v;
    else if (key === "max-age" && Number.isFinite(Number(v))) maxAge = Number(v);
    else if (key === "expires" && v) {
      const parsed = Date.parse(v);
      if (Number.isFinite(parsed)) expires = parsed / 1000;
    } else if (key === "secure") secure = true;
    else if (key === "httponly") httpOnly = true;
    else if (key === "samesite") {
      const normalized = v.toLowerCase();
      if (normalized === "strict") sameSite = "Strict";
      else if (normalized === "lax") sameSite = "Lax";
      else if (normalized === "none") sameSite = "None";
    }
  }
  if (maxAge !== undefined) {
    expires = Date.now() / 1000 + maxAge;
    if (maxAge <= 0) remove = true;
  }
  if (expires !== undefined && expires <= Date.now() / 1000) remove = true;
  return {
    name,
    value,
    domain,
    path: cookiePath,
    ...(expires !== undefined && expires > 0 ? { expires } : {}),
    secure,
    httpOnly,
    ...(sameSite ? { sameSite } : {}),
    remove,
  };
}

/** Merge Set-Cookie lines with a scoped cookie snapshot, including deletions. */
export function mergeSetCookieRecords(
  cookies: CookieRecord[],
  lines: string[] | string | undefined,
  responseUrl: string
): CookieRecord[] {
  if (!lines) return cookies;
  const next = cookies.map((cookie) => ({ ...cookie }));
  const setCookieLines = Array.isArray(lines) ? lines : [lines];
  for (const line of setCookieLines) {
    const parsed = parseSetCookie(line, responseUrl);
    if (!parsed) continue;
    const idx = next.findIndex(
      (cookie) =>
        cookie.name === parsed.name &&
        cookie.domain === parsed.domain &&
        (cookie.path || "/") === parsed.path
    );
    if (parsed.remove) {
      if (idx >= 0) next.splice(idx, 1);
      continue;
    }
    const { remove: _remove, ...cookie } = parsed;
    if (idx >= 0) next[idx] = cookie;
    else next.push(cookie);
  }
  return next;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function emptyRuntime(): AccountRuntime {
  return {
    cooldownUntil: {},
    lastUsed: 0,
    consecutiveFailures: 0,
    dailyUsed: 0,
    dailyDay: todayUtc(),
    success: 0,
    failure: 0,
  };
}

export class AccountPool {
  private accounts: Account[] = [];
  private statsTimer?: ReturnType<typeof setTimeout>;
  private saveTimer?: ReturnType<typeof setTimeout>;
  private runtime = new Map<string, AccountRuntime>();
  private storedStats = new Map<
    string,
    { success: number; failure: number; lastError?: string; lastSuccessAt?: number; lastFailureAt?: number }
  >();
  private inflight = new Map<string, number>();
  private refreshingCookies = new Set<string>();
  private workerCursor = new Map<string, number>();
  private acquireCursor = 0;
  private cursor = 0;
  private rampDone = new Map<string, Set<number>>();
  private rampChains = new Map<string, Promise<void>>();

  load() {
    const file = path.resolve(config.accountsFile);
    if (!fs.existsSync(file)) {
      this.accounts = [];
      return;
    }
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const list = Array.isArray(raw) ? raw : raw.accounts || [];
    this.accounts = list.map((a: any) => ({
      ...a,
      proxy: typeof a.proxy === "string" && a.proxy.trim() ? a.proxy.trim() : undefined,
      notes: typeof a.notes === "string" && a.notes.trim() ? a.notes.trim() : undefined,
      tags: Array.isArray(a.tags) ? a.tags.map(String) : undefined,
      priority: Number.isFinite(Number(a.priority)) ? Number(a.priority) : 0,
      dailyQuotaLimit: Number.isFinite(Number(a.dailyQuotaLimit)) ? Math.max(0, Math.trunc(Number(a.dailyQuotaLimit))) : 0,
      cookies: normalizeCookies(a.cookies),
    }));
    this.loadStats();
  }

  private loadStats() {
    const file = path.resolve(config.statsFile);
    if (!fs.existsSync(file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      const stored = raw.accounts || {};
      for (const acc of this.accounts) {
        const s = stored[acc.id];
        if (!s) continue;
        this.storedStats.set(acc.id, {
          success: Number(s.success) || 0,
          failure: Number(s.failure) || 0,
          lastError: typeof s.lastError === "string" ? s.lastError : undefined,
          lastSuccessAt: Number(s.lastSuccessAt) || undefined,
          lastFailureAt: Number(s.lastFailureAt) || undefined,
        });
        const r = this.rt(acc.id);
        r.success = Number(s.success) || 0;
        r.failure = Number(s.failure) || 0;
        r.lastError = typeof s.lastError === "string" ? s.lastError : undefined;
        r.lastSuccessAt = Number(s.lastSuccessAt) || undefined;
        r.lastFailureAt = Number(s.lastFailureAt) || undefined;
      }
    } catch {
      /* a broken stats file must not stop the service */
    }
  }

  saveStats() {
    if (this.statsTimer) {
      clearTimeout(this.statsTimer);
      this.statsTimer = undefined;
    }
    const file = path.resolve(config.statsFile);
    const accounts: Record<string, unknown> = {};
    for (const acc of this.accounts) {
      const r = this.rt(acc.id);
      accounts[acc.id] = {
        success: r.success,
        failure: r.failure,
        lastError: r.lastError,
        lastSuccessAt: r.lastSuccessAt,
        lastFailureAt: r.lastFailureAt,
      };
    }
    writeAtomic(file, JSON.stringify({ accounts }, null, 2) + "\n");
  }

  private scheduleStatsSave() {
    if (this.statsTimer) return;
    this.statsTimer = setTimeout(() => {
      this.statsTimer = undefined;
      this.saveStats();
    }, 1000);
    this.statsTimer.unref?.();
  }

  all() {
    return this.accounts;
  }

  count() {
    return this.accounts.filter((a) => !a.disabled).length;
  }

  eligibleCount(modelRpc?: string) {
    const now = Date.now();
    return this.accounts.filter((a) => {
      if (a.disabled || this.refreshingCookies.has(a.id)) return false;
      const r = this.rt(a.id);
      if (r.authFailed || r.verifyRequired) return false;
      if (this.isDailyQuotaExceeded(a, r)) return false;
      if (modelRpc && (r.cooldownUntil[modelRpc] || 0) > now) return false;
      if (!modelRpc && Object.values(r.cooldownUntil).some((t) => (t || 0) > now)) return false;
      return true;
    }).length;
  }

  private syncDaily(r: AccountRuntime) {
    const day = todayUtc();
    if (r.dailyDay !== day) {
      r.dailyDay = day;
      r.dailyUsed = 0;
    }
  }

  private isDailyQuotaExceeded(a: Account, r: AccountRuntime): boolean {
    this.syncDaily(r);
    return Boolean(a.dailyQuotaLimit && a.dailyQuotaLimit > 0 && r.dailyUsed >= a.dailyQuotaLimit);
  }

  rt(id: string): AccountRuntime {
    let r = this.runtime.get(id);
    if (!r) {
      r = emptyRuntime();
      this.runtime.set(id, r);
    }
    return r;
  }

  stateOf(acc: Account, now = Date.now()): AccountState {
    if (acc.disabled) return "disabled";
    const r = this.rt(acc.id);
    if (r.authFailed) return "auth_required";
    if (r.verifyRequired) return "verify_required";
    if (this.isDailyQuotaExceeded(acc, r)) return "cooling";
    if (Object.values(r.cooldownUntil).some((t) => (t || 0) > now)) return "cooling";
    if ((this.inflight.get(acc.id) || 0) > 0) return "busy";
    return "ready";
  }

  markResult(id: string, ok: boolean, error?: string) {
    const r = this.rt(id);
    this.syncDaily(r);
    if (ok) {
      r.success += 1;
      r.dailyUsed += 1;
      r.consecutiveFailures = 0;
      r.lastSuccessAt = Date.now();
      this.scheduleStatsSave();
      return;
    }
    r.failure += 1;
    r.consecutiveFailures += 1;
    r.lastFailureAt = Date.now();
    r.lastError = redactSecrets(error || "").slice(0, 300) || "unknown error";
    this.scheduleStatsSave();
  }

  resetStats(id: string) {
    const r = this.rt(id);
    r.success = 0;
    r.failure = 0;
    r.dailyUsed = 0;
    r.dailyDay = todayUtc();
    r.lastError = undefined;
    r.lastSuccessAt = undefined;
    r.lastFailureAt = undefined;
    r.consecutiveFailures = 0;
    this.saveStats();
  }

  remove(id: string) {
    this.accounts = this.accounts.filter((a) => a.id !== id);
    this.runtime.delete(id);
    this.storedStats.delete(id);
    this.inflight.delete(id);
    this.workerCursor.delete(id);
    this.resetRamp(id);
    this.saveStats();
  }

  addOrUpdate(acc: Account) {
    const idx = this.accounts.findIndex((a) => a.id === acc.id);
    const prev = this.runtime.get(acc.id) ?? this.storedStats.get(acc.id);
    const normalized: Account = {
      ...acc,
      proxy: typeof acc.proxy === "string" && acc.proxy.trim() ? acc.proxy.trim() : undefined,
      notes: typeof acc.notes === "string" && acc.notes.trim() ? acc.notes.trim() : undefined,
      tags: Array.isArray(acc.tags) ? acc.tags.map((t) => String(t).trim()).filter(Boolean) : undefined,
      priority: Number.isFinite(Number(acc.priority)) ? Number(acc.priority) : 0,
      dailyQuotaLimit: Number.isFinite(Number(acc.dailyQuotaLimit)) ? Math.max(0, Math.trunc(Number(acc.dailyQuotaLimit))) : 0,
    };
    if (idx >= 0) this.accounts[idx] = normalized;
    else this.accounts.push(normalized);
    // New cookies clear cooldowns, auth failures, and verification blocks, but keep counters.
    this.runtime.set(acc.id, {
      cooldownUntil: {},
      lastUsed: 0,
      authFailed: false,
      verifyRequired: false,
      verifyReason: undefined,
      consecutiveFailures: 0,
      dailyUsed: 0,
      dailyDay: todayUtc(),
      success: prev?.success ?? 0,
      failure: prev?.failure ?? 0,
      lastError: prev?.lastError,
      lastSuccessAt: prev?.lastSuccessAt,
      lastFailureAt: prev?.lastFailureAt,
    });
  }

  /** PoolRouter: least-loaded eligible account (respecting optional tags & priority); ties rotate. */
  acquire(modelRpc: string, requiredTag?: string): { account: Account; workerIndex: number } | null {
    const now = Date.now();
    const workers = Math.max(1, config.workersPerAccount);
    const eligible = (acc: Account) => {
      if (acc.disabled || this.refreshingCookies.has(acc.id)) return false;
      const r = this.rt(acc.id);
      if (r.authFailed || r.verifyRequired) return false;
      if (this.isDailyQuotaExceeded(acc, r)) return false;
      if ((r.cooldownUntil[modelRpc] || 0) > now) return false;
      return true;
    };

    let list = this.accounts.filter(eligible);
    if (!list.length) return null;

    if (requiredTag) {
      const tagged = list.filter((a) => a.tags?.includes(requiredTag));
      if (tagged.length) list = tagged;
    }

    // Prefer accounts with free worker capacity during parallel bursts (falls back if all saturated).
    const withCapacity = list.filter((a) => (this.inflight.get(a.id) || 0) < workers);
    if (withCapacity.length) list = withCapacity;

    const strategy = config.routingStrategy || "least_loaded";
    let acc: Account | undefined;

    if (strategy === "round_robin") {
      const listIds = new Set(list.map((a) => a.id));
      const start = this.acquireCursor % this.accounts.length;
      for (let offset = 0; offset < this.accounts.length; offset++) {
        const index = (start + offset) % this.accounts.length;
        const candidate = this.accounts[index];
        if (candidate && listIds.has(candidate.id)) {
          acc = candidate;
          this.acquireCursor = (index + 1) % this.accounts.length;
          break;
        }
      }
    } else if (strategy === "fill_first") {
      // Highest priority first, then configured account order; spills to next when saturated/cooling.
      const sorted = list.slice().sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
      acc = sorted[0];
    } else if (strategy === "random") {
      acc = list[Math.floor(Math.random() * list.length)];
    } else {
      // least_loaded: fewest in-flight requests, tie-break by priority then round-robin.
      let leastLoad = Infinity;
      for (const account of list) {
        leastLoad = Math.min(leastLoad, this.inflight.get(account.id) || 0);
      }
      const leastLoaded = list.filter((account) => (this.inflight.get(account.id) || 0) === leastLoad);
      let maxPriority = -Infinity;
      for (const account of leastLoaded) {
        maxPriority = Math.max(maxPriority, account.priority ?? 0);
      }
      const candidateIds = new Set(
        leastLoaded.filter((account) => (account.priority ?? 0) === maxPriority).map((account) => account.id)
      );

      const start = this.acquireCursor % this.accounts.length;
      for (let offset = 0; offset < this.accounts.length; offset++) {
        const index = (start + offset) % this.accounts.length;
        const candidate = this.accounts[index];
        if (candidate && candidateIds.has(candidate.id)) {
          acc = candidate;
          this.acquireCursor = (index + 1) % this.accounts.length;
          break;
        }
      }
    }
    if (!acc) return null;

    this.inflight.set(acc.id, (this.inflight.get(acc.id) || 0) + 1);
    this.rt(acc.id).lastUsed = now;
    const next = this.workerCursor.get(acc.id) || 0;
    this.workerCursor.set(acc.id, next + 1);
    return { account: acc, workerIndex: next % workers };
  }

  release(id: string) {
    this.inflight.set(id, Math.max(0, (this.inflight.get(id) || 1) - 1));
  }

  rampActive(id: string) {
    return (this.rampDone.get(id)?.size ?? 0) < Math.max(1, config.workersPerAccount);
  }

  markRampWarm(id: string, workerIndex: number) {
    const warm = this.rampDone.get(id) ?? new Set<number>();
    if (warm.has(workerIndex)) return;
    warm.add(workerIndex);
    this.rampDone.set(id, warm);
    const workers = Math.max(1, config.workersPerAccount);
    if (warm.size >= workers) console.log("warmup ramp complete for " + id + " (" + workers + " tabs); concurrency enabled");
  }

  markRampCold(id: string, workerIndex: number) {
    this.rampDone.get(id)?.delete(workerIndex);
  }

  resetRamp(id: string) {
    this.rampDone.delete(id);
  }

  resetRamps() {
    this.rampDone.clear();
    this.rampChains.clear();
  }

  async rampWait(id: string): Promise<() => void> {
    if (!this.rampActive(id)) return () => {};
    const prev = this.rampChains.get(id) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    this.rampChains.set(id, prev.then(() => held));
    await prev;
    return release;
  }

  inflightOf(id: string) {
    return this.inflight.get(id) || 0;
  }

  beginCookieRefresh(id: string): boolean {
    if (this.refreshingCookies.has(id) || this.inflightOf(id) > 0) return false;
    this.refreshingCookies.add(id);
    return true;
  }

  endCookieRefresh(id: string) {
    this.refreshingCookies.delete(id);
  }

  pick(modelRpc: string): Account | null {
    const now = Date.now();
    const list = this.accounts.filter(
      (a) =>
        !a.disabled &&
        !this.refreshingCookies.has(a.id) &&
        !this.rt(a.id).authFailed &&
        !this.rt(a.id).verifyRequired
    );
    if (!list.length) return null;
    for (let i = 0; i < list.length; i++) {
      const acc = list[(this.cursor + i) % list.length];
      const cool = this.rt(acc.id).cooldownUntil[modelRpc] || 0;
      if (cool > now) continue;
      this.cursor = (this.cursor + i + 1) % list.length;
      this.rt(acc.id).lastUsed = now;
      return acc;
    }
    return null;
  }

  coolDown(id: string, modelRpc: string, ms: number) {
    const r = this.rt(id);
    r.cooldownUntil[modelRpc] = Math.max(r.cooldownUntil[modelRpc] || 0, Date.now() + ms);
  }

  resetCircuitBreaker(id?: string) {
    const targets = id ? [id] : this.accounts.map((a) => a.id);
    let count = 0;
    for (const target of targets) {
      const r = this.runtime.get(target);
      if (!r) continue;
      r.cooldownUntil = {};
      r.authFailed = false;
      r.verifyRequired = false;
      r.verifyReason = undefined;
      r.consecutiveFailures = 0;
      count++;
    }
    return count;
  }

  markAuthFailed(id: string, failed = true) {
    this.rt(id).authFailed = failed;
  }

  markVerifyRequired(id: string, failed = true, reason?: string) {
    const r = this.rt(id);
    r.verifyRequired = failed;
    r.verifyReason = failed ? reason || "CAPTCHA or verification challenge detected" : undefined;
  }

  save() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    const file = path.resolve(config.accountsFile);
    const data = this.accounts.map((a) => ({
      id: a.id,
      email: a.email,
      ...(a.proxy ? { proxy: a.proxy } : {}),
      ...(a.notes ? { notes: a.notes } : {}),
      ...(a.tags?.length ? { tags: a.tags } : {}),
      ...(a.priority ? { priority: a.priority } : {}),
      ...(a.dailyQuotaLimit ? { dailyQuotaLimit: a.dailyQuotaLimit } : {}),
      disabled: a.disabled,
      cookies: a.cookies,
      lastCookieRefreshAt: a.lastCookieRefreshAt,
      lastCookieRefreshResult: a.lastCookieRefreshResult,
    }));
    writeAtomic(file, JSON.stringify({ accounts: data }, null, 2) + "\n");
  }

  reload() {
    this.load();
  }

  applySetCookies(id: string, lines: string[] | string | undefined, responseUrl = "https://flow.google.com/") {
    if (!lines) return;
    const acc = this.accounts.find((a) => a.id === id);
    if (!acc) return;
    const next = mergeSetCookieRecords(acc.cookies, lines, responseUrl);
    this.replaceCookies(id, next);
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.save();
    }, 2000);
    this.saveTimer.unref?.();
  }

  replaceCookies(id: string, cookies: CookieRecord[]) {
    const acc = this.accounts.find((a) => a.id === id);
    if (!acc || JSON.stringify(acc.cookies) === JSON.stringify(cookies)) return;
    acc.cookies = cookies;
    this.scheduleSave();
  }

  recordCookieRefresh(id: string, result: "success" | "auth_required" | "error") {
    const acc = this.accounts.find((a) => a.id === id);
    if (!acc) return;
    acc.lastCookieRefreshAt = Date.now();
    acc.lastCookieRefreshResult = result;
    this.scheduleSave();
  }

  exportData() {
    return this.accounts.map((a) => ({
      id: a.id,
      email: a.email,
      ...(a.proxy ? { proxy: a.proxy } : {}),
      ...(a.notes ? { notes: a.notes } : {}),
      tags: a.tags ?? [],
      priority: a.priority ?? 0,
      dailyQuotaLimit: a.dailyQuotaLimit ?? 0,
      disabled: !!a.disabled,
      cookies: a.cookies,
      lastCookieRefreshAt: a.lastCookieRefreshAt,
      lastCookieRefreshResult: a.lastCookieRefreshResult,
    }));
  }

  snapshot() {
    const now = Date.now();
    return this.accounts.map((a) => {
      const r = this.rt(a.id);
      this.syncDaily(r);
      const cooling = Object.entries(r.cooldownUntil).filter(([, t]) => (t || 0) > now);
      return {
        id: a.id,
        email: a.email,
        proxy: maskProxyUrl(a.proxy),
        notes: a.notes ?? null,
        tags: a.tags ?? [],
        priority: a.priority ?? 0,
        dailyQuotaLimit: a.dailyQuotaLimit ?? 0,
        dailyUsed: r.dailyUsed,
        state: this.stateOf(a, now),
        disabled: !!a.disabled,
        authFailed: !!r.authFailed,
        verifyRequired: !!r.verifyRequired,
        verifyReason: r.verifyReason ?? null,
        consecutiveFailures: r.consecutiveFailures,
        inflight: this.inflight.get(a.id) || 0,
        cookies: a.cookies.length,
        cookieHealth: analyzeCookieHealth(a.cookies),
        rampWarm: !this.rampActive(a.id),
        rampWarmTabs: this.rampDone.get(a.id)?.size ?? 0,
        success: r.success,
        failure: r.failure,
        lastError: r.lastError ?? null,
        lastSuccessAt: r.lastSuccessAt ?? null,
        lastFailureAt: r.lastFailureAt ?? null,
        lastCookieRefreshAt: a.lastCookieRefreshAt ?? null,
        lastCookieRefreshResult: a.lastCookieRefreshResult ?? null,
        cooldownUntil: Object.fromEntries(cooling),
      };
    });
  }
}

export const accountPool = new AccountPool();
