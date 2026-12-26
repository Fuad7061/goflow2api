#!/usr/bin/env node
/**
 * Zero-dependency secret leak scanner.
 * Usage: node scripts/check-secrets.mjs [--staged]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const staged = process.argv.includes("--staged");
const gitArgs = staged ? ["diff", "--cached", "--name-only"] : ["ls-files"];
const files = execFileSync("git", gitArgs, { encoding: "utf8" })
  .split(/\r?\n/)
  .map((s) => s.trim())
  .filter(Boolean);

const FORBIDDEN_FILES = [
  /(^|\/)\.env($|\.)/i,
  /(^|\/)data\/accounts\.json$/i,
  /(^|\/)data\/settings\.json$/i,
  /(^|\/)data\/stats\.json$/i,
  /(^|\/)data\/logs\.jsonl$/i,
  /\.(pem|key|p12|pfx|exe)$/i,
];
const ALLOW_FILES = new Set([".env.example", "data/accounts.example.json"]);

const PATTERNS = [
  { name: "GitHub Token", re: /gh[pousr]_[A-Za-z0-9_]{20,}/ },
  { name: "Google OAuth Token", re: /ya29\.[A-Za-z0-9._\-]{16,}/ },
  { name: "OpenAI-style Key", re: /sk-(?:proj-)?[A-Za-z0-9\-_]{24,}/ },
  { name: "Google Cookie Value", re: /(__Secure-1PSID|SAPISID|OSID|LSID)=[A-Za-z0-9._\-/]{24,}/ },
  { name: "Private Key Block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

const findings = [];
for (const file of files) {
  if (ALLOW_FILES.has(file)) continue;
  if (FORBIDDEN_FILES.some((re) => re.test(file))) {
    findings.push(`${file}: forbidden file tracked in git`);
    continue;
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
  if (file === "scripts/check-secrets.mjs") continue;
  const text = fs.readFileSync(file, "utf8");
  for (const { name, re } of PATTERNS) {
    if (re.test(text)) findings.push(`${file}: matched ${name}`);
  }
}

if (findings.length) {
  console.error("Secret scan failed:");
  for (const f of findings) console.error("  - " + f);
  process.exit(1);
}
console.log(`Secret scan passed (${files.length} files checked).`);
