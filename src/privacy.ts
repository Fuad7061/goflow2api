const URL_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/:?#,;"'<>@=]+:[^\s@,;'"<>]+)@([A-Za-z0-9.\-\[\]:]+)/g;
const GOOGLE_COOKIE_RE =
  /\b(__Secure-(?:1|3)PSID(?:TS|CC|RTS)?|__Secure-(?:1|3)PAPISID|__Secure-OSID|SAPISID|APISID|HSID|SSID|SIDCC|OSID|LSID)\s*=\s*([^\s;,'"<>}{]+)/gi;
const BEARER_RE = /\b(Bearer)\s+([A-Za-z0-9._~+/=-]{8,})/gi;
const TOKEN_RES = [
  /ya29\.[A-Za-z0-9._\-]{10,}/g,
  /1\/\/[A-Za-z0-9._\-]{10,}/g,
  /gh[pousr]_[A-Za-z0-9_]{16,}/g,
  /AIza[0-9A-Za-z\-_]{20,}/g,
  /sk-(?:proj-)?[A-Za-z0-9\-_]{16,}/g,
];

/** Redact credentials, cookies, and API tokens from errors, logs, and webhook alerts. */
export function redactSecrets(input: unknown): string {
  let out = String(input ?? "");
  if (!out) return "";
  out = out.replace(URL_USERINFO_RE, "$1***:***@$3");
  out = out.replace(GOOGLE_COOKIE_RE, "$1=***");
  out = out.replace(BEARER_RE, "$1 ***");
  for (const re of TOKEN_RES) {
    out = out.replace(re, "***");
  }
  return out;
}

/** Mask proxy user:pass in API snapshots while leaving host:port readable. */
export function maskProxyUrl(proxy?: string | null): string | null {
  if (!proxy) return null;
  return redactSecrets(proxy);
}
