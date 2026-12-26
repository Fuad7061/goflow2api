import { config } from "./config.js";

export type TempUploadResult = {
  provider: "litterbox" | "tmpfiles";
  url: string;
  directUrl: string;
  expiresAt: string;
};

const MAX_TMPFILES_SECONDS = 48 * 3600; // tmpfiles.org API max is 172800s (48h)

function tmpfilesDirectUrl(viewerUrl: string): string {
  try {
    const u = new URL(viewerUrl);
    if (u.hostname.endsWith("tmpfiles.org") && !u.pathname.startsWith("/dl/")) {
      u.pathname = "/dl" + (u.pathname.startsWith("/") ? "" : "/") + u.pathname;
      return u.toString();
    }
  } catch {
    /* leave unchanged */
  }
  return viewerUrl;
}

function litterboxRetention(hours: number): "1h" | "12h" | "24h" | "72h" {
  if (hours <= 1) return "1h";
  if (hours <= 12) return "12h";
  if (hours <= 24) return "24h";
  return "72h";
}

function retentionMs(provider: "litterbox" | "tmpfiles", hours: number): number {
  if (provider === "litterbox") {
    const slot = litterboxRetention(hours);
    const map = { "1h": 1, "12h": 12, "24h": 24, "72h": 72 };
    return map[slot] * 3600_000;
  }
  return Math.min(Math.max(60, Math.trunc(hours * 3600)), MAX_TMPFILES_SECONDS) * 1000;
}

async function uploadLitterbox(
  data: Buffer,
  filename: string,
  contentType: string,
  hours: number,
  timeoutMs: number
): Promise<TempUploadResult> {
  const time = litterboxRetention(hours);
  const form = new FormData();
  form.append("reqtype", "fileupload");
  form.append("time", time);
  form.append("fileToUpload", new Blob([new Uint8Array(data)], { type: contentType }), filename);

  const res = await fetch("https://litterbox.catbox.moe/resources/internals/api.php", {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = (await res.text()).trim();
  if (!res.ok || !/^https?:\/\//i.test(text)) {
    throw new Error(`litterbox upload failed (HTTP ${res.status}): ${text.slice(0, 160)}`);
  }
  return {
    provider: "litterbox",
    url: text,
    directUrl: text,
    expiresAt: new Date(Date.now() + retentionMs("litterbox", hours)).toISOString(),
  };
}

async function uploadTmpfiles(
  data: Buffer,
  filename: string,
  contentType: string,
  hours: number,
  timeoutMs: number
): Promise<TempUploadResult> {
  const expireSeconds = Math.min(Math.max(60, Math.trunc(hours * 3600)), MAX_TMPFILES_SECONDS);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(data)], { type: contentType }), filename);
  form.append("expire", String(expireSeconds));

  const res = await fetch("https://tmpfiles.org/api/v1/upload", {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json: any = await res.json().catch(() => null);
  const viewerUrl = json?.data?.url;
  if (!res.ok || typeof viewerUrl !== "string" || !/^https?:\/\//i.test(viewerUrl)) {
    throw new Error(`tmpfiles upload failed (HTTP ${res.status}): ${JSON.stringify(json)?.slice(0, 160)}`);
  }
  return {
    provider: "tmpfiles",
    url: viewerUrl,
    directUrl: tmpfilesDirectUrl(viewerUrl),
    expiresAt: new Date(Date.now() + expireSeconds * 1000).toISOString(),
  };
}

/**
 * Upload generated media to a temporary external host with fallback.
 * - "litterbox": true 72h retention, max 1 GB.
 * - "tmpfiles": max 48h retention (172800s), max 100 MB, viewer + direct /dl/ URL.
 * - "auto": uses litterbox first when expireHours > 48, otherwise tmpfiles first, falling back to the other.
 */
export async function uploadToTempHost(
  data: Buffer,
  filename: string,
  contentType: string,
  opts?: { provider?: "auto" | "litterbox" | "tmpfiles"; expireHours?: number }
): Promise<TempUploadResult> {
  const provider = opts?.provider ?? config.tempUploadProvider;
  const hours = opts?.expireHours ?? config.tempUploadExpireHours;
  const timeoutMs = config.tempUploadTimeoutMs;

  const order: Array<"litterbox" | "tmpfiles"> =
    provider === "litterbox"
      ? ["litterbox"]
      : provider === "tmpfiles"
        ? ["tmpfiles"]
        : hours > 48
          ? ["litterbox", "tmpfiles"]
          : ["tmpfiles", "litterbox"];

  let lastErr: unknown;
  for (const p of order) {
    try {
      return p === "litterbox"
        ? await uploadLitterbox(data, filename, contentType, hours, timeoutMs)
        : await uploadTmpfiles(data, filename, contentType, hours, timeoutMs);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("temp host upload failed");
}
