import { request, ProxyAgent } from "undici";
import { cookieHeader, mergeSetCookieRecords, type CookieRecord } from "./accounts.js";
import { config } from "./config.js";

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36";
const agents = new Map<string, ProxyAgent>();

function dispatcher(proxyUrl?: string) {
  const url = (proxyUrl ?? config.proxyUrl).trim();
  if (!url) return undefined;
  let a = agents.get(url);
  if (!a) {
    a = new ProxyAgent(url);
    agents.set(url, a);
  }
  return a;
}

export type CookieRefreshResult =
  | { ok: true; cookies: CookieRecord[]; changed: boolean }
  | { ok: false; authRequired: boolean; error: string };

function isGoogleHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "google.com" || host.endsWith(".google.com");
}

/** Validate and rotate a Google session through RotateCookiesPage + Flow SNlM0e check without Chrome. */
export async function refreshFlowCookies(cookies: CookieRecord[], proxyUrl?: string): Promise<CookieRefreshResult> {
  if (!cookies.length) {
    return { ok: false, authRequired: true, error: "cookie jar is empty" };
  }

  const proxyDispatcher = dispatcher(proxyUrl);
  let url = new URL("https://accounts.google.com/RotateCookiesPage");
  let updated = cookies.map((cookie) => ({ ...cookie }));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);
  timeout.unref?.();

  try {
    for (let hop = 0; hop < 6; hop++) {
      if (url.protocol !== "https:" || !isGoogleHost(url.hostname)) {
        return { ok: false, authRequired: true, error: "Google redirected outside trusted hosts" };
      }

      const rotated = await request(url, {
        dispatcher: proxyDispatcher,
        headersTimeout: 20_000,
        bodyTimeout: 20_000,
        signal: controller.signal,
        headers: {
          "user-agent": UA,
          "accept-language": "en-US,en;q=0.9",
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          referer: "https://flow.google.com/",
          cookie: cookieHeader(updated, url.hostname, url.pathname),
        },
      });
      const setCookie = rotated.headers["set-cookie"];
      updated = mergeSetCookieRecords(updated, setCookie, url.href);
      await rotated.body.text();

      const locationHeader = rotated.headers.location;
      const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
      if (rotated.statusCode >= 300 && rotated.statusCode < 400 && location) {
        const next = new URL(location, url);
        if (!isGoogleHost(next.hostname) || next.protocol !== "https:") {
          return { ok: false, authRequired: true, error: "Google redirected outside trusted hosts" };
        }
        if (isGoogleSignInUrl(next)) {
          return { ok: false, authRequired: true, error: "Google requires sign-in to rotate cookies" };
        }
        url = next;
        continue;
      }

      if (rotated.statusCode === 401) {
        return {
          ok: false,
          authRequired: true,
          error: "Google rejected the session cookies: HTTP 401",
        };
      }
      if (rotated.statusCode < 200 || rotated.statusCode >= 300) {
        return {
          ok: false,
          authRequired: false,
          error: `Google cookie rotation failed: HTTP ${rotated.statusCode}`,
        };
      }
      if (
        url.hostname !== "accounts.google.com" ||
        url.pathname.replace(/\/+$/, "").toLowerCase() !== "/rotatecookiespage" ||
        isGoogleSignInUrl(url)
      ) {
        return {
          ok: false,
          authRequired: true,
          error: "Google did not return the cookie rotation page",
        };
      }

      // RotateCookiesPage can return 200 even when flow.google.com's own OSID
      // session is expired. Verify Flow itself actually returns SNlM0e so the
      // dashboard never falsely reports a logged-out account as "ready".
      const flowRes = await request("https://flow.google.com/", {
        dispatcher: proxyDispatcher,
        headersTimeout: 20_000,
        bodyTimeout: 20_000,
        signal: controller.signal,
        headers: {
          "user-agent": UA,
          "accept-language": "en-US,en;q=0.9",
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          cookie: cookieHeader(updated, "flow.google.com", "/"),
        },
      });
      updated = mergeSetCookieRecords(updated, flowRes.headers["set-cookie"], "https://flow.google.com/");
      const flowHtml = await flowRes.body.text();
      if (flowRes.statusCode === 401 || flowRes.statusCode === 403) {
        return {
          ok: false,
          authRequired: true,
          error: `Flow rejected the session cookies: HTTP ${flowRes.statusCode}`,
        };
      }
      if (flowRes.statusCode >= 300 && flowRes.statusCode < 400) {
        const loc = Array.isArray(flowRes.headers.location) ? flowRes.headers.location[0] : flowRes.headers.location;
        if (loc && /signin|servicelogin/i.test(loc)) {
          return {
            ok: false,
            authRequired: true,
            error: "Flow redirected to sign-in; re-import cookies including OSID & LSID",
          };
        }
      }
      if (flowRes.statusCode >= 200 && flowRes.statusCode < 300) {
        const hasAt = /SNlM0e["']?\s*:\s*\\?"([^"\\]+)/.test(flowHtml);
        if (!hasAt) {
          return {
            ok: false,
            authRequired: true,
            error: "Flow session expired (no SNlM0e on flow.google.com); re-import cookies",
          };
        }
      }

      return {
        ok: true,
        cookies: updated,
        changed: JSON.stringify(updated) !== JSON.stringify(cookies),
      };
    }
    return { ok: false, authRequired: false, error: "Google cookie rotation redirect limit exceeded" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, authRequired: false, error: message || "Flow cookie refresh failed" };
  } finally {
    clearTimeout(timeout);
  }
}

function isGoogleSignInUrl(url: URL): boolean {
  return url.hostname === "accounts.google.com" && /\/((v\d+\/)?signin|servicelogin)(\/|$)/i.test(url.pathname);
}
