import fs from "node:fs";
import path from "node:path";

/** Lightweight zero-dependency .env loader (does not override existing env vars). */
function loadDotEnv() {
  const envPath = path.resolve(".env");
  if (!fs.existsSync(envPath)) return;
  try {
    const raw = fs.readFileSync(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!key || process.env[key] !== undefined) continue;
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      process.env[key] = val;
    }
  } catch {
    /* ignore unreadable .env */
  }
}

loadDotEnv();

function intEnv(name: string, fallback: number, min = 0): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) ? Math.max(min, Math.trunc(v)) : fallback;
}

const cookieRefreshIntervalMs = intEnv("COOKIE_REFRESH_INTERVAL_MS", 25 * 60_000, 60_000);
const tabIdleMs = intEnv("TAB_IDLE_MS", 10 * 60_000, 0);
const chromeIdleCloseMs = intEnv("CHROME_IDLE_CLOSE_MS", 30 * 60_000, 0);
const editConcurrency = intEnv("MAX_EDIT_CONCURRENCY", 4, 1);
const queueSize = intEnv("MAX_QUEUE_SIZE", 128, 0);
const tempUploadProviderRaw = (process.env.TEMP_UPLOAD_PROVIDER || "tmpfiles").toLowerCase();
const tempUploadProvider: "auto" | "litterbox" | "tmpfiles" =
  tempUploadProviderRaw === "litterbox" || tempUploadProviderRaw === "auto" ? tempUploadProviderRaw : "tmpfiles";
const routingStrategyRaw = (process.env.ROUTING_STRATEGY || "least_loaded").toLowerCase();
const routingStrategy: "least_loaded" | "round_robin" | "fill_first" | "random" =
  routingStrategyRaw === "round_robin" || routingStrategyRaw === "fill_first" || routingStrategyRaw === "random"
    ? routingStrategyRaw
    : "least_loaded";

export const config = {
  port: intEnv("PORT", 3000, 1),
  host: process.env.HOST || "0.0.0.0",
  authKey: process.env.AUTH_KEY ?? "admin123",
  accountsFile: process.env.ACCOUNTS_FILE || "data/accounts.json",
  statsFile: process.env.STATS_FILE || "data/stats.json",
  logsFile: process.env.LOGS_FILE || "data/logs.jsonl",
  templatesFile: process.env.TEMPLATES_FILE || "data/templates.json",
  settingsFile: process.env.SETTINGS_FILE || "data/settings.json",
  logMaxBytes: intEnv("LOG_MAX_BYTES", 20 * 1024 * 1024, 1024 * 1024),
  logRetentionDays: intEnv("LOG_RETENTION_DAYS", 7, 0),
  alertWebhookUrl: process.env.ALERT_WEBHOOK_URL || "",
  requestRateLimitPerMin: intEnv("REQUEST_RATE_LIMIT_PER_MIN", 0, 0),
  quotaCooldownHours: intEnv("QUOTA_COOLDOWN_HOURS", 6, 1),
  riskCooldownMinutes: intEnv("RISK_COOLDOWN_MINUTES", 5, 1),
  maxFailoverAttempts: intEnv("MAX_FAILOVER_ATTEMPTS", 3, 1),
  publicBaseUrl: process.env.PUBLIC_BASE_URL || "",
  proxyUrl: process.env.FLOW_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "",
  defaultModel: process.env.DEFAULT_MODEL || "nano-banana-3",
  defaultAspect: process.env.DEFAULT_ASPECT || "16:9",
  default2k: (process.env.DEFAULT_2K || "true") !== "false",
  imageDir: process.env.IMAGE_DIR || "data/images",
  // Default 72 hours for local hosted links (only written when keepLocalCopy=true or temp upload fails).
  imageTtlMs: intEnv("IMAGE_TTL_MS", 72 * 3600_000, 60_000),
  keepLocalCopy: (process.env.KEEP_LOCAL_COPY || "false") === "true",
  // External temporary file host enabled by default & first priority (saves VPS storage).
  tempUploadEnabled: (process.env.TEMP_UPLOAD_ENABLED || "true") !== "false",
  tempUploadProvider,
  tempUploadExpireHours: intEnv("TEMP_UPLOAD_EXPIRE_HOURS", 48, 1),
  tempUploadTimeoutMs: intEnv("TEMP_UPLOAD_TIMEOUT_MS", 30_000, 5_000),
  cookieRefreshIntervalMs,
  chromeHeadless: (process.env.CHROME_HEADLESS || "true") !== "false",
  chromeCdpUrl: process.env.CHROME_CDP_URL || "",
  chromePrewarm: process.env.CHROME_PREWARM === "true",
  tabIdleMs,
  chromeIdleCloseMs,
  maxBrowserSlots: intEnv("MAX_BROWSER_SLOTS", 4, 1),
  generateTimeoutMs: intEnv("GENERATE_TIMEOUT_MS", 180_000, 15_000),
  maxConcurrency: intEnv("MAX_CONCURRENCY", 8, 1),
  maxEditConcurrency: editConcurrency,
  maxQueueSize: queueSize,
  queueTimeoutMs: intEnv("QUEUE_TIMEOUT_MS", 120_000, 1_000),
  workersPerAccount: intEnv("WORKERS_PER_ACCOUNT", 2, 1),
  routingStrategy,
  agentMode: (process.env.AGENT_MODE || "false") === "true",
  blockHeavyResources: (process.env.BLOCK_HEAVY_RESOURCES || "true") !== "false",
};
