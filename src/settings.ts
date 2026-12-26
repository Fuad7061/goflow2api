import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

export type RuntimeSettings = {
  authKey: string;
  publicBaseUrl: string;
  proxyUrl: string;
  requestRateLimitPerMin: number;
  defaultModel: string;
  defaultAspect: string;
  default2k: boolean;
  agentMode: boolean;
  maxConcurrency: number;
  maxEditConcurrency: number;
  workersPerAccount: number;
  routingStrategy: "least_loaded" | "round_robin" | "fill_first" | "random";
  maxBrowserSlots: number;
  maxQueueSize: number;
  queueTimeoutMs: number;
  generateTimeoutMs: number;
  quotaCooldownHours: number;
  riskCooldownMinutes: number;
  maxFailoverAttempts: number;
  cookieRefreshIntervalMin: number;
  tabIdleMin: number;
  chromeIdleCloseMin: number;
  blockHeavyResources: boolean;
  imageTtlHours: number;
  keepLocalCopy: boolean;
  tempUploadEnabled: boolean;
  tempUploadProvider: "auto" | "litterbox" | "tmpfiles";
  tempUploadExpireHours: number;
  logMaxBytesMB: number;
  logRetentionDays: number;
  alertWebhookUrl: string;
};

const VALID_MODELS = new Set(["nano-banana-3", "nano-banana-pro", "nano-banana-2.1", "nano-banana-2-lite"]);
const VALID_ASPECTS = new Set(["1:1", "4:3", "3:4", "16:9", "9:16"]);
const VALID_PROVIDERS = new Set(["auto", "litterbox", "tmpfiles"]);
const VALID_STRATEGIES = new Set(["least_loaded", "round_robin", "fill_first", "random"]);

function writeAtomic(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function currentFromConfig(): RuntimeSettings {
  return {
    authKey: config.authKey,
    publicBaseUrl: config.publicBaseUrl,
    proxyUrl: config.proxyUrl,
    requestRateLimitPerMin: config.requestRateLimitPerMin,
    defaultModel: config.defaultModel,
    defaultAspect: config.defaultAspect,
    default2k: config.default2k,
    agentMode: config.agentMode,
    maxConcurrency: config.maxConcurrency,
    maxEditConcurrency: config.maxEditConcurrency,
    workersPerAccount: config.workersPerAccount,
    routingStrategy: config.routingStrategy,
    maxBrowserSlots: config.maxBrowserSlots,
    maxQueueSize: config.maxQueueSize,
    queueTimeoutMs: config.queueTimeoutMs,
    generateTimeoutMs: config.generateTimeoutMs,
    quotaCooldownHours: config.quotaCooldownHours,
    riskCooldownMinutes: config.riskCooldownMinutes,
    maxFailoverAttempts: config.maxFailoverAttempts,
    cookieRefreshIntervalMin: Math.max(1, Math.round(config.cookieRefreshIntervalMs / 60_000)),
    tabIdleMin: Math.max(0, Math.round(config.tabIdleMs / 60_000)),
    chromeIdleCloseMin: Math.max(0, Math.round(config.chromeIdleCloseMs / 60_000)),
    blockHeavyResources: config.blockHeavyResources,
    imageTtlHours: Math.max(1, Math.round(config.imageTtlMs / 3600_000)),
    keepLocalCopy: config.keepLocalCopy,
    tempUploadEnabled: config.tempUploadEnabled,
    tempUploadProvider: config.tempUploadProvider,
    tempUploadExpireHours: config.tempUploadExpireHours,
    logMaxBytesMB: Math.max(1, Math.round(config.logMaxBytes / 1048576)),
    logRetentionDays: config.logRetentionDays,
    alertWebhookUrl: config.alertWebhookUrl,
  };
}

class SettingsStore {
  private defaults: RuntimeSettings;
  private onApply?: (s: RuntimeSettings) => void;

  constructor() {
    this.defaults = currentFromConfig();
  }

  setApplyHook(fn: (s: RuntimeSettings) => void) {
    this.onApply = fn;
  }

  get(): RuntimeSettings {
    return currentFromConfig();
  }

  getDefaults(): RuntimeSettings {
    return { ...this.defaults };
  }

  load() {
    const file = path.resolve(config.settingsFile);
    if (!fs.existsSync(file)) return;
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (saved && typeof saved === "object") {
        this.applyPatch(saved, false);
      }
    } catch {
      /* ignore corrupt settings file */
    }
  }

  /** Validate, apply live to config, and optionally persist to data/settings.json. */
  applyPatch(patch: Record<string, unknown>, persist = true): RuntimeSettings {
    const cur = this.get();
    const next: RuntimeSettings = { ...cur };

    if (typeof patch.authKey === "string") next.authKey = patch.authKey.trim();
    if (typeof patch.publicBaseUrl === "string") next.publicBaseUrl = patch.publicBaseUrl.trim().replace(/\/+$/, "");
    if (typeof patch.proxyUrl === "string") next.proxyUrl = patch.proxyUrl.trim();
    if (typeof patch.alertWebhookUrl === "string") next.alertWebhookUrl = patch.alertWebhookUrl.trim();

    if (patch.requestRateLimitPerMin !== undefined) {
      next.requestRateLimitPerMin = clampInt(patch.requestRateLimitPerMin, cur.requestRateLimitPerMin, 0, 100_000);
    }
    if (typeof patch.defaultModel === "string" && VALID_MODELS.has(patch.defaultModel)) {
      next.defaultModel = patch.defaultModel;
    }
    if (typeof patch.defaultAspect === "string" && VALID_ASPECTS.has(patch.defaultAspect)) {
      next.defaultAspect = patch.defaultAspect;
    }
    if (typeof patch.default2k === "boolean") next.default2k = patch.default2k;
    if (typeof patch.agentMode === "boolean") next.agentMode = patch.agentMode;
    if (typeof patch.blockHeavyResources === "boolean") next.blockHeavyResources = patch.blockHeavyResources;
    if (typeof patch.keepLocalCopy === "boolean") next.keepLocalCopy = patch.keepLocalCopy;
    if (typeof patch.tempUploadEnabled === "boolean") next.tempUploadEnabled = patch.tempUploadEnabled;

    if (typeof patch.tempUploadProvider === "string" && VALID_PROVIDERS.has(patch.tempUploadProvider)) {
      next.tempUploadProvider = patch.tempUploadProvider as RuntimeSettings["tempUploadProvider"];
    }
    if (typeof patch.routingStrategy === "string" && VALID_STRATEGIES.has(patch.routingStrategy)) {
      next.routingStrategy = patch.routingStrategy as RuntimeSettings["routingStrategy"];
    }

    if (patch.maxConcurrency !== undefined) next.maxConcurrency = clampInt(patch.maxConcurrency, cur.maxConcurrency, 1, 256);
    if (patch.maxEditConcurrency !== undefined) next.maxEditConcurrency = clampInt(patch.maxEditConcurrency, cur.maxEditConcurrency, 1, 64);
    if (patch.workersPerAccount !== undefined) next.workersPerAccount = clampInt(patch.workersPerAccount, cur.workersPerAccount, 1, 8);
    if (patch.maxBrowserSlots !== undefined) next.maxBrowserSlots = clampInt(patch.maxBrowserSlots, cur.maxBrowserSlots, 1, 32);
    if (patch.maxQueueSize !== undefined) next.maxQueueSize = clampInt(patch.maxQueueSize, cur.maxQueueSize, 0, 1024);
    if (patch.queueTimeoutMs !== undefined) next.queueTimeoutMs = clampInt(patch.queueTimeoutMs, cur.queueTimeoutMs, 1000, 600_000);
    if (patch.generateTimeoutMs !== undefined) next.generateTimeoutMs = clampInt(patch.generateTimeoutMs, cur.generateTimeoutMs, 15_000, 600_000);
    if (patch.quotaCooldownHours !== undefined) next.quotaCooldownHours = clampInt(patch.quotaCooldownHours, cur.quotaCooldownHours, 1, 72);
    if (patch.riskCooldownMinutes !== undefined) next.riskCooldownMinutes = clampInt(patch.riskCooldownMinutes, cur.riskCooldownMinutes, 1, 180);
    if (patch.maxFailoverAttempts !== undefined) next.maxFailoverAttempts = clampInt(patch.maxFailoverAttempts, cur.maxFailoverAttempts, 1, 10);
    if (patch.cookieRefreshIntervalMin !== undefined) next.cookieRefreshIntervalMin = clampInt(patch.cookieRefreshIntervalMin, cur.cookieRefreshIntervalMin, 1, 240);
    if (patch.tabIdleMin !== undefined) next.tabIdleMin = clampInt(patch.tabIdleMin, cur.tabIdleMin, 0, 1440);
    if (patch.chromeIdleCloseMin !== undefined) next.chromeIdleCloseMin = clampInt(patch.chromeIdleCloseMin, cur.chromeIdleCloseMin, 0, 1440);
    if (patch.imageTtlHours !== undefined) next.imageTtlHours = clampInt(patch.imageTtlHours, cur.imageTtlHours, 1, 720);
    if (patch.tempUploadExpireHours !== undefined) next.tempUploadExpireHours = clampInt(patch.tempUploadExpireHours, cur.tempUploadExpireHours, 1, 72);
    if (patch.logMaxBytesMB !== undefined) next.logMaxBytesMB = clampInt(patch.logMaxBytesMB, cur.logMaxBytesMB, 1, 500);
    if (patch.logRetentionDays !== undefined) next.logRetentionDays = clampInt(patch.logRetentionDays, cur.logRetentionDays, 0, 365);

    // Mutate live config object so every module sees changes immediately.
    config.authKey = next.authKey;
    config.publicBaseUrl = next.publicBaseUrl;
    config.proxyUrl = next.proxyUrl;
    config.requestRateLimitPerMin = next.requestRateLimitPerMin;
    config.defaultModel = next.defaultModel;
    config.defaultAspect = next.defaultAspect;
    config.default2k = next.default2k;
    config.agentMode = next.agentMode;
    config.maxConcurrency = next.maxConcurrency;
    config.maxEditConcurrency = next.maxEditConcurrency;
    config.workersPerAccount = next.workersPerAccount;
    config.routingStrategy = next.routingStrategy;
    config.maxBrowserSlots = next.maxBrowserSlots;
    config.maxQueueSize = next.maxQueueSize;
    config.queueTimeoutMs = next.queueTimeoutMs;
    config.generateTimeoutMs = next.generateTimeoutMs;
    config.quotaCooldownHours = next.quotaCooldownHours;
    config.riskCooldownMinutes = next.riskCooldownMinutes;
    config.maxFailoverAttempts = next.maxFailoverAttempts;
    config.cookieRefreshIntervalMs = next.cookieRefreshIntervalMin * 60_000;
    config.tabIdleMs = next.tabIdleMin * 60_000;
    config.chromeIdleCloseMs = next.chromeIdleCloseMin * 60_000;
    config.blockHeavyResources = next.blockHeavyResources;
    config.imageTtlMs = next.imageTtlHours * 3600_000;
    config.keepLocalCopy = next.keepLocalCopy;
    config.tempUploadEnabled = next.tempUploadEnabled;
    config.tempUploadProvider = next.tempUploadProvider;
    config.tempUploadExpireHours = next.tempUploadExpireHours;
    config.logMaxBytes = next.logMaxBytesMB * 1048576;
    config.logRetentionDays = next.logRetentionDays;
    config.alertWebhookUrl = next.alertWebhookUrl;

    this.onApply?.(next);
    if (persist) this.save(next);
    return next;
  }

  resetToDefaults(): RuntimeSettings {
    const file = path.resolve(config.settingsFile);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return this.applyPatch(this.defaults, false);
  }

  private save(settings: RuntimeSettings) {
    writeAtomic(path.resolve(config.settingsFile), JSON.stringify(settings, null, 2) + "\n");
  }
}

export const settingsStore = new SettingsStore();
