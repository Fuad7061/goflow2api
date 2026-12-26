import Fastify, { type FastifyReply } from "fastify";
import multipart from "@fastify/multipart";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "./config.js";
import { accountPool, parseCookieHeader, type CookieRecord } from "./accounts.js";
import { generateImages, gate } from "./generate.js";
import { MODELS, aspectFromSize } from "./models.js";
import { clearAllImages, deleteImage, getImage, imageStats, listImages, sweeper, sweepDisk } from "./store.js";
import { hostedUrls, imageResponse } from "./image-response.js";
import { Session } from "./google/session.js";
import { browserHub } from "./google/browser.js";
import { MAX_INPUT_BYTES, readEdit } from "./edit-images.js";
import { Semaphore } from "./semaphore.js";
import { refreshFlowCookies } from "./cookie-check.js";
import { logStore } from "./logs.js";
import { eventBus, type AppEvent } from "./events.js";
import { templateStore } from "./templates.js";
import { settingsStore } from "./settings.js";
import { redactSecrets } from "./privacy.js";

const app = Fastify({ logger: { level: process.env.LOG_LEVEL || "info" }, bodyLimit: 30 * 1024 * 1024 });
const editGate = new Semaphore(config.maxEditConcurrency, config.maxQueueSize);

await app.register(multipart, { limits: { fileSize: MAX_INPUT_BYTES + 1, files: 4, fields: 32 } });

function auth(req: any) {
  const configured = config.authKey
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!configured.length) return;
  const h = req.headers["authorization"] || "";
  let key = String(h).replace(/^Bearer\s+/i, "").trim();
  if (!key && req.url?.startsWith("/api/events") && req.query?.key) {
    key = String(req.query.key).trim();
  }
  if (!configured.includes(key)) {
    const err: any = new Error("invalid api key");
    err.statusCode = 401;
    throw err;
  }
}

const rateBuckets: number[] = [];
function checkRateLimit(): boolean {
  const limit = config.requestRateLimitPerMin;
  if (!limit || limit <= 0) return true;
  const now = Date.now();
  const cutoff = now - 60_000;
  while (rateBuckets.length && rateBuckets[0] < cutoff) rateBuckets.shift();
  if (rateBuckets.length >= limit) return false;
  rateBuckets.push(now);
  return true;
}

app.addHook("onRequest", async (req, reply) => {
  const pathname = req.url.split("?")[0];
  // The dashboard page itself is static HTML; API calls carry the Bearer key.
  if (
    pathname === "/" ||
    pathname === "/api/info" ||
    pathname.startsWith("/images/") ||
    pathname === "/health" ||
    pathname === "/admin"
  ) {
    return;
  }
  try {
    auth(req);
  } catch (e: any) {
    return reply.code(401).send({ error: { message: e.message, type: "invalid_request_error", code: "invalid_api_key" } });
  }
  if (pathname.startsWith("/v1/images/") || pathname === "/v1/chat/completions") {
    if (!checkRateLimit()) {
      return reply.code(429).send({
        error: {
          message: `rate limit exceeded (${config.requestRateLimitPerMin} req/min)`,
          type: "rate_limit_error",
          code: "rate_limit_exceeded",
        },
      });
    }
  }
});

app.get("/health", async () => ({
  ok: true,
  uptimeSec: Math.floor(process.uptime()),
  accounts: accountPool.count(),
  eligibleAccounts: accountPool.eligibleCount(),
  workersPerAccount: config.workersPerAccount,
  maxConcurrency: config.maxConcurrency,
  browser: browserHub.status(),
  gate: gate.stats(),
  editGate: editGate.stats(),
}));

app.get("/api/events", async (req, reply) => {
  reply.hijack();
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
  });
  const send = (ev: AppEvent) => {
    try {
      reply.raw.write(`data: ${JSON.stringify(ev)}\n\n`);
    } catch {}
  };
  send({ type: "ping", at: Date.now() });
  const listener = (ev: AppEvent) => send(ev);
  eventBus.on("event", listener);
  const keepalive = setInterval(() => send({ type: "ping", at: Date.now() }), 25_000);
  keepalive.unref?.();
  req.raw.once("close", () => {
    clearInterval(keepalive);
    eventBus.off("event", listener);
  });
});

app.get("/v1/models", async () => ({
  object: "list",
  data: MODELS.map((m) => ({ id: m.id, object: "model", owned_by: "google-flow", created: 0 })),
}));

function aspectOf(size?: string, aspect?: string): string {
  return aspectFromSize(size, aspect || (!size ? config.defaultAspect : undefined));
}

function requestBaseUrl(req: any): string {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const xfProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const xfHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const proto = xfProto || req.protocol || "http";
  const host = xfHost || String(req.headers.host || "").trim();
  return host ? `${proto}://${host}` : `http://127.0.0.1:${config.port}`;
}

function upscale(quality: unknown) {
  return quality === "2k" ? true : quality === "1k" ? false : config.default2k;
}

// IncomingMessage can close as soon as the body has been read. Only the
// response tells us if the peer left while waiting for work to finish.
function disconnectSignal(reply: FastifyReply) {
  const controller = new AbortController();
  if (reply.raw.destroyed) controller.abort();
  else reply.raw.once("close", () => {
    if (!reply.raw.writableFinished) controller.abort();
  });
  return controller.signal;
}

function actualResolution(images: Awaited<ReturnType<typeof generateImages>>): "1k" | "2k" | "mixed" | undefined {
  const resolutions = new Set(images.map((image) => image.resolution));
  if (resolutions.size === 1) return resolutions.values().next().value;
  if (resolutions.size > 1) return "mixed";
  return undefined;
}

app.post("/v1/images/generations", async (req, reply) => {
  const {
    prompt: input,
    size,
    aspect_ratio,
    response_format,
    model,
    quality,
    n: count,
    upload_tmp,
    temp_provider,
    temp_expire_hours,
  } = (req.body || {}) as any;
  req.body = undefined;
  const prompt = String(input || "").trim();
  if (!prompt) return reply.code(400).send({ error: { message: "prompt is required", type: "invalid_request_error" } });

  const started = Date.now();
  const aspect = aspectOf(size, aspect_ratio);
  const format = response_format === "b64_json" ? "b64_json" : "url";
  const modelName = String(model || config.defaultModel);
  const n = Number(count || 1);
  const signal = disconnectSignal(reply);

  try {
    const images = await generateImages({
      prompt,
      signal,
      modelName,
      n,
      aspect,
      upscale2k: upscale(quality),
    });
    if (signal.aborted) return reply.hijack();
    const result = await imageResponse(images, prompt, format, {
      model: modelName,
      baseUrl: requestBaseUrl(req),
      uploadTmp: typeof upload_tmp === "boolean" ? upload_tmp : undefined,
      tempProvider: temp_provider === "litterbox" || temp_provider === "tmpfiles" || temp_provider === "auto" ? temp_provider : undefined,
      tempExpireHours: Number.isFinite(Number(temp_expire_hours)) && Number(temp_expire_hours) > 0 ? Number(temp_expire_hours) : undefined,
    });
    logStore.add({
      at: started,
      ms: Date.now() - started,
      ok: true,
      model: modelName,
      aspect,
      resolution: actualResolution(images),
      n,
      prompt: prompt,
      kind: "generate",
      account: images[0]?.account,
      format,
      bytes: images.reduce((sum, img) => sum + img.buffer.length, 0),
      attempts: (images as any).attempts,
    });
    eventBus.emitEvent({ type: "log", at: Date.now(), ok: true, kind: "generate", model: modelName, account: images[0]?.account, ms: Date.now() - started });
    if (format === "url") eventBus.emitEvent({ type: "gallery", at: Date.now(), action: "add" });
    eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "result" });
    return reply.type("application/json; charset=utf-8").send(result);
  } catch (e: any) {
    if (signal.aborted) return reply.hijack();
    logStore.add({
      at: started,
      ms: Date.now() - started,
      ok: false,
      model: modelName,
      aspect,
      n,
      prompt: prompt,
      kind: "generate",
      error: redactSecrets(e?.message || e).slice(0, 300),
      account: e?.account,
      format,
      attempts: e?.attempts,
    });
    eventBus.emitEvent({ type: "log", at: Date.now(), ok: false, kind: "generate", model: modelName, account: e?.account, ms: Date.now() - started });
    eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "error" });
    req.log.error({ err: String(e?.stack || e?.message || e) }, "generation failed");
    const busy = /server busy/.test(String(e?.message || ""));
    const quota = /QUOTA/.test(String(e?.code || "") + String(e?.message || ""));
    return reply.code(quota || busy ? 429 : 502).send({
      error: {
        message: String(e?.message || e).slice(0, 500),
        type: quota || busy ? "rate_limit_error" : "upstream_error",
        code: e?.code || "upstream_error",
      },
    });
  }
});

// Acquire before Fastify decodes JSON or consumes uploaded files. The normal
// generation gate is too late to bound memory for queued edit requests.
app.post("/v1/images/edits", {
  onRequest: async (req, reply) => {
    const signal = disconnectSignal(reply);
    try {
      const release = await editGate.acquire(config.queueTimeoutMs, signal);
      if (signal.aborted) {
        release();
        return reply.hijack();
      }
      reply.raw.once("close", release);
    } catch {
      if (signal.aborted) return reply.hijack();
      return reply.code(429).send({ error: { message: "server busy: edit limit reached", type: "rate_limit_error" } });
    }
  },
}, async (req, reply) => {
  const signal = disconnectSignal(reply);
  let edit;
  try {
    edit = await readEdit(req, signal);
  } catch (e: any) {
    if (signal.aborted) return reply.hijack();
    return reply.code(400).send({ error: { message: String(e?.message || e).slice(0, 200), type: "invalid_request_error" } });
  }
  const { images, fields } = edit;
  const { model, size, aspect_ratio: aspect, response_format: format } = fields;
  const prompt = String(fields.prompt || "");
  const n = Number(fields.n) || 1;

  if (!images.length) return reply.code(400).send({ error: { message: "image is required", type: "invalid_request_error" } });
  if (!prompt.trim()) return reply.code(400).send({ error: { message: "prompt is required", type: "invalid_request_error" } });

  const started = Date.now();
  const editAspect = aspectOf(size, aspect);
  const editFormat = format === "b64_json" ? "b64_json" : "url";
  const editModel = String(model || config.defaultModel);

  try {
    const out = await generateImages({
      prompt: prompt.trim(),
      signal,
      modelName: editModel,
      n,
      aspect: editAspect,
      upscale2k: upscale(fields.quality),
      images,
    });
    if (signal.aborted) return reply.hijack();
    const result = await imageResponse(out, prompt, editFormat, {
      model: editModel,
      baseUrl: requestBaseUrl(req),
      uploadTmp:
        fields.upload_tmp === "true" || fields.upload_tmp === true
          ? true
          : fields.upload_tmp === "false" || fields.upload_tmp === false
            ? false
            : undefined,
      tempProvider:
        fields.temp_provider === "litterbox" || fields.temp_provider === "tmpfiles" || fields.temp_provider === "auto"
          ? fields.temp_provider
          : undefined,
    });
    logStore.add({
      at: started,
      ms: Date.now() - started,
      ok: true,
      model: editModel,
      aspect: editAspect,
      resolution: actualResolution(out),
      n,
      prompt: prompt.trim(),
      kind: "edit",
      account: out[0]?.account,
      format: editFormat,
      bytes: out.reduce((sum, img) => sum + img.buffer.length, 0),
    });
    eventBus.emitEvent({ type: "log", at: Date.now(), ok: true, kind: "edit", model: editModel, account: out[0]?.account, ms: Date.now() - started });
    if (editFormat === "url") eventBus.emitEvent({ type: "gallery", at: Date.now(), action: "add" });
    eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "result" });
    return reply.type("application/json; charset=utf-8").send(result);
  } catch (e: any) {
    if (signal.aborted) return reply.hijack();
    logStore.add({
      at: started,
      ms: Date.now() - started,
      ok: false,
      model: editModel,
      aspect: editAspect,
      n,
      prompt: prompt.trim(),
      kind: "edit",
      error: String(e?.message || e).slice(0, 300),
      account: e?.account,
      format: editFormat,
    });
    req.log.error({ err: String(e?.stack || e?.message || e) }, "upstream call failed");
    const busy = /server busy/.test(String(e?.message || ""));
    const quota = /QUOTA/.test(String(e?.code || "") + String(e?.message || ""));
    return reply.code(quota || busy ? 429 : 502).send({
      error: {
        message: String(e?.message || e).slice(0, 500),
        type: quota || busy ? "rate_limit_error" : "upstream_error",
        code: e?.code || "upstream_error",
      },
    });
  }
});


function chatOptions(body: any) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  let lastUser;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUser = messages[i];
      break;
    }
  }
  let prompt = "";
  if (typeof lastUser?.content === "string") prompt = lastUser.content;
  else if (Array.isArray(lastUser?.content)) {
    prompt = lastUser.content.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n");
  }
  return {
    prompt: String(prompt || body.prompt || "").trim(),
    chatModel: String(body.model || config.defaultModel),
    n: Number(body.n || 1),
    stream: Boolean(body.stream),
  };
}

app.post("/v1/chat/completions", async (req, reply) => {
  const { prompt, chatModel, n, stream } = chatOptions(req.body || {});
  req.body = undefined;
  if (!prompt) return reply.code(400).send({ error: { message: "prompt is required", type: "invalid_request_error" } });

  const started = Date.now();
  const chatAspect = config.defaultAspect;
  const signal = disconnectSignal(reply);

  try {
    const images = await generateImages({
      prompt,
      signal,
      modelName: chatModel,
      n,
      aspect: chatAspect,
      upscale2k: config.default2k,
    });
    if (signal.aborted) return reply.hijack();
    const urls = await hostedUrls(images, { prompt, model: chatModel, baseUrl: requestBaseUrl(req) });
    logStore.add({
      at: started,
      ms: Date.now() - started,
      ok: true,
      model: chatModel,
      aspect: chatAspect,
      resolution: actualResolution(images),
      n,
      prompt: prompt,
      kind: "chat",
      account: images[0]?.account,
      format: "url",
      bytes: images.reduce((sum, img) => sum + img.buffer.length, 0),
    });
    const content = urls.map((u) => "![image](" + u + ")").join("\n");
    const created = Math.floor(Date.now() / 1000);
    const id = "chatcmpl-" + created + "-" + Math.random().toString(36).slice(2, 8);

    if (stream) {
      reply.hijack();
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const chunk = {
        id,
        object: "chat.completion.chunk",
        created,
        model: chatModel,
        choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
      };
      reply.raw.write("data: " + JSON.stringify(chunk) + "\n\n");
      reply.raw.write(
        "data: " + JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\n\n"
      );
      reply.raw.write("data: [DONE]\n\n");
      reply.raw.end();
      return;
    }

    return {
      id,
      object: "chat.completion",
      created,
      model: chatModel,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
  } catch (e: any) {
    if (signal.aborted) return reply.hijack();
    logStore.add({
      at: started,
      ms: Date.now() - started,
      ok: false,
      model: chatModel,
      aspect: chatAspect,
      n,
      prompt: prompt,
      kind: "chat",
      error: String(e?.message || e).slice(0, 300),
      account: e?.account,
      format: "url",
    });
    req.log.error({ err: String(e?.stack || e?.message || e) }, "upstream call failed");
    const busy = /server busy/.test(String(e?.message || ""));
    const quota = /QUOTA/.test(String(e?.code || "") + String(e?.message || ""));
    return reply.code(quota || busy ? 429 : 502).send({
      error: {
        message: String(e?.message || e).slice(0, 500),
        type: quota || busy ? "rate_limit_error" : "upstream_error",
        code: e?.code || "upstream_error",
      },
    });
  }
});

const adminFile = new URL("./web/admin.html", import.meta.url);

// Serve the dashboard directly at "/"; keep /admin redirecting cleanly.
app.get("/", async (_req, reply) => reply.type("text/html; charset=utf-8").send(fs.createReadStream(adminFile)));
app.get("/admin", async (_req, reply) => reply.redirect("/"));
app.get("/api/info", async () => ({
  name: "flowgoogle2api",
  models: MODELS.map((m) => m.id),
  endpoints: ["/v1/models", "/v1/images/generations", "/v1/images/edits", "/v1/chat/completions"],
}));

let imageRecovery: Promise<void>;
app.get("/images/:name", async (req, reply) => {
  const name = (req.params as any).name as string;
  const id = name.split(".")[0];
  let e = getImage(id);
  if (!e) {
    await imageRecovery;
    e = getImage(id);
  }
  if (!e) return reply.code(404).send({ error: { message: "not found" } });
  const file = await fs.promises.open(e.file, "r").catch((err) => {
    if (err.code !== "ENOENT") throw err;
  });
  if (!file) return reply.code(404).send({ error: { message: "not found" } });
  reply.header("content-type", e.contentType);
  const maxAge = Math.max(0, Math.min(300, Math.floor((e.expires - Date.now()) / 1000)));
  reply.header("cache-control", `public, max-age=${maxAge}`);
  return reply.send(file.createReadStream());
});

app.get("/v1/accounts", async () => ({ data: accountPool.snapshot() }));

app.get("/admin/api/accounts", async () => ({ data: accountPool.snapshot() }));

app.get("/admin/api/accounts/export", async (_req, reply) => {
  const date = new Date().toISOString().slice(0, 10);
  const accounts = accountPool.exportData();
  return reply
    .header("content-disposition", `attachment; filename="flow-accounts-${date}.json"`)
    .header("cache-control", "no-store")
    .type("application/json; charset=utf-8")
    .send({ version: 2, exportedAt: new Date().toISOString(), accounts });
});

app.get("/admin/api/accounts/:id/cookies", async (req, reply) => {
  const id = String((req.params as any).id || "");
  const acc = accountPool.all().find((a) => a.id === id);
  if (!acc) return reply.code(404).send({ error: { message: "account not found" } });
  const header = acc.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  return {
    ok: true,
    id: acc.id,
    count: acc.cookies.length,
    cookieHeader: header,
    cookies: acc.cookies,
  };
});

app.post("/admin/api/accounts/import", async (req, reply) => {
  const body = (req.body || {}) as any;
  const list = Array.isArray(body)
    ? body
    : Array.isArray(body.accounts)
      ? body.accounts
      : body.id && Array.isArray(body.cookies)
        ? [body]
        : [];
  if (!list.length) {
    return reply.code(400).send({ error: { message: "No valid accounts found in JSON" } });
  }
  let imported = 0;
  for (const item of list) {
    if (!item || typeof item.id !== "string" || !item.id.trim()) continue;
    let cookies: CookieRecord[] = [];
    if (Array.isArray(item.cookies)) {
      cookies = item.cookies
        .filter((c: any) => c && typeof c.name === "string" && typeof c.value === "string")
        .map((c: any): CookieRecord => ({
          name: c.name,
          value: c.value,
          domain: String(c.domain || ".google.com"),
          path: String(c.path || "/"),
          ...(Number.isFinite(Number(c.expires)) && Number(c.expires) > 0 ? { expires: Number(c.expires) } : {}),
          ...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
          ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
          ...(c.sameSite === "Strict" || c.sameSite === "Lax" || c.sameSite === "None" ? { sameSite: c.sameSite } : {}),
        }));
    } else if (typeof item.cookie === "string" && item.cookie.trim()) {
      cookies = parseCookieHeader(item.cookie);
    }
    if (!cookies.length) continue;
    accountPool.addOrUpdate({
      id: item.id.trim(),
      email: typeof item.email === "string" ? item.email.trim() || undefined : undefined,
      proxy: typeof item.proxy === "string" ? item.proxy.trim() || undefined : undefined,
      notes: typeof item.notes === "string" ? item.notes.trim() || undefined : undefined,
      tags: Array.isArray(item.tags) ? item.tags.map(String) : undefined,
      priority: Number.isFinite(Number(item.priority)) ? Number(item.priority) : 0,
      dailyQuotaLimit: Number.isFinite(Number(item.dailyQuotaLimit)) ? Math.max(0, Math.trunc(Number(item.dailyQuotaLimit))) : 0,
      disabled: Boolean(item.disabled),
      cookies,
      lastCookieRefreshAt: Number(item.lastCookieRefreshAt) || undefined,
      lastCookieRefreshResult:
        item.lastCookieRefreshResult === "success" || item.lastCookieRefreshResult === "auth_required" || item.lastCookieRefreshResult === "error"
          ? item.lastCookieRefreshResult
          : undefined,
    });
    await browserHub.closeAccount(item.id.trim());
    imported++;
  }
  if (!imported) {
    return reply.code(400).send({ error: { message: "No accounts with valid cookies found in JSON" } });
  }
  accountPool.save();
  eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "import" });
  return { ok: true, imported };
});

app.post("/admin/api/accounts", async (req, reply) => {
  const body = (req.body || {}) as any;
  const id = String(body.id || "").trim() || "main";
  let cookies: CookieRecord[] = [];
  if (Array.isArray(body.cookies)) {
    cookies = body.cookies
      .filter((c: any) => c && typeof c.name === "string" && typeof c.value === "string")
      .map((c: any): CookieRecord => ({
        name: c.name,
        value: c.value,
        domain: String(c.domain || ".google.com"),
        path: String(c.path || "/"),
        ...(Number.isFinite(Number(c.expires)) && Number(c.expires) > 0 ? { expires: Number(c.expires) } : {}),
        ...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
        ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
        ...(c.sameSite === "Strict" || c.sameSite === "Lax" || c.sameSite === "None" ? { sameSite: c.sameSite } : {}),
      }));
  } else if (typeof body.cookie === "string") {
    cookies = parseCookieHeader(body.cookie);
  }
  if (!cookies.length) return reply.code(400).send({ error: { message: "cookie is empty" } });

  const existing = accountPool.all().find((a) => a.id === id);
  const proxy = typeof body.proxy === "string" && body.proxy.trim() ? body.proxy.trim() : existing?.proxy;
  const verification = await refreshFlowCookies(cookies, proxy);
  if (!verification.ok) {
    return reply.code(400).send({ error: { message: "Cookie validation failed: " + verification.error } });
  }
  cookies = verification.cookies;

  const tags = Array.isArray(body.tags)
    ? body.tags.map((t: unknown) => String(t).trim()).filter(Boolean)
    : typeof body.tags === "string"
      ? body.tags.split(",").map((t: string) => t.trim()).filter(Boolean)
      : existing?.tags;
  const priority = Number.isFinite(Number(body.priority)) ? Number(body.priority) : existing?.priority;
  const dailyQuotaLimit = Number.isFinite(Number(body.dailyQuotaLimit))
    ? Math.max(0, Math.trunc(Number(body.dailyQuotaLimit)))
    : existing?.dailyQuotaLimit;
  const notes = typeof body.notes === "string" ? body.notes.trim() || undefined : existing?.notes;
  accountPool.addOrUpdate({
    id,
    email: typeof body.email === "string" && body.email.trim() ? body.email.trim() : existing?.email,
    proxy: typeof body.proxy === "string" ? body.proxy.trim() || undefined : existing?.proxy,
    notes,
    tags,
    priority,
    dailyQuotaLimit,
    disabled: typeof body.disabled === "boolean" ? body.disabled : existing?.disabled,
    cookies,
    lastCookieRefreshAt: Date.now(),
    lastCookieRefreshResult: "success",
  });
  await browserHub.closeAccount(id);
  accountPool.save();
  eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "upsert" });
  return { ok: true, verified: true, data: accountPool.snapshot().find((a) => a.id === id) };
});

app.delete("/admin/api/accounts/:id", async (req) => {
  const id = String((req.params as any).id || "");
  accountPool.remove(id);
  await browserHub.closeAccount(id);
  accountPool.save();
  eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "delete" });
  return { ok: true };
});

app.patch("/admin/api/accounts/:id", async (req, reply) => {
  const id = String((req.params as any).id || "");
  const body = (req.body || {}) as any;
  const acc = accountPool.all().find((a) => a.id === id);
  if (!acc) return reply.code(404).send({ error: { message: "account not found" } });
  let closeContext = false;
  if (typeof body.disabled === "boolean") acc.disabled = body.disabled;
  if (typeof body.email === "string") acc.email = body.email.trim() || undefined;
  if (typeof body.notes === "string") acc.notes = body.notes.trim() || undefined;
  if (typeof body.proxy === "string") {
    const nextProxy = body.proxy.trim() || undefined;
    if (nextProxy !== acc.proxy) {
      acc.proxy = nextProxy;
      closeContext = true;
    }
  }
  if (Array.isArray(body.tags)) {
    acc.tags = body.tags.map((t: unknown) => String(t).trim()).filter(Boolean);
  } else if (typeof body.tags === "string") {
    acc.tags = body.tags.split(",").map((t: string) => t.trim()).filter(Boolean);
  }
  if (Number.isFinite(Number(body.priority))) acc.priority = Number(body.priority);
  if (Number.isFinite(Number(body.dailyQuotaLimit))) {
    acc.dailyQuotaLimit = Math.max(0, Math.trunc(Number(body.dailyQuotaLimit)));
  }
  // Optional cookie update when editing an existing account.
  let newCookies: CookieRecord[] | undefined;
  if (Array.isArray(body.cookies) && body.cookies.length) {
    newCookies = body.cookies
      .filter((c: any) => c && typeof c.name === "string" && typeof c.value === "string")
      .map((c: any): CookieRecord => ({
        name: c.name,
        value: c.value,
        domain: String(c.domain || ".google.com"),
        path: String(c.path || "/"),
        ...(Number.isFinite(Number(c.expires)) && Number(c.expires) > 0 ? { expires: Number(c.expires) } : {}),
        ...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
        ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
        ...(c.sameSite === "Strict" || c.sameSite === "Lax" || c.sameSite === "None" ? { sameSite: c.sameSite } : {}),
      }));
  } else if (typeof body.cookie === "string" && body.cookie.trim()) {
    newCookies = parseCookieHeader(body.cookie);
  }
  if (newCookies && newCookies.length) {
    const verification = await refreshFlowCookies(newCookies, acc.proxy);
    if (!verification.ok) {
      return reply.code(400).send({ error: { message: "Cookie validation failed: " + verification.error } });
    }
    acc.cookies = verification.cookies;
    acc.lastCookieRefreshAt = Date.now();
    acc.lastCookieRefreshResult = "success";
    accountPool.markAuthFailed(id, false);
    accountPool.markVerifyRequired(id, false);
    closeContext = true;
  }
  if (closeContext) await browserHub.closeAccount(id);
  accountPool.save();
  eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "patch" });
  return { ok: true, data: accountPool.snapshot().find((a) => a.id === id) };
});

app.post("/admin/api/accounts/:id/reset-stats", async (req, reply) => {
  const id = String((req.params as any).id || "");
  if (!accountPool.all().some((a) => a.id === id)) {
    return reply.code(404).send({ error: { message: "account not found" } });
  }
  accountPool.resetStats(id);
  eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "reset_stats" });
  return { ok: true };
});

app.post("/admin/api/accounts/:id/test", async (req, reply) => {
  const id = String((req.params as any).id || "");
  const acc = accountPool.all().find((a) => a.id === id);
  if (!acc) return reply.code(404).send({ error: { message: "account not found" } });
  const started = Date.now();
  const result = await refreshFlowCookies(acc.cookies, acc.proxy);
  const latencyMs = Date.now() - started;
  if (!result.ok) {
    accountPool.recordCookieRefresh(id, result.authRequired ? "auth_required" : "error");
    if (result.authRequired) accountPool.markAuthFailed(id, true);
    eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "test" });
    return reply.code(400).send({ ok: false, id, latencyMs, authRequired: result.authRequired, error: result.error });
  }
  accountPool.replaceCookies(id, result.cookies);
  accountPool.recordCookieRefresh(id, "success");
  accountPool.markAuthFailed(id, false);
  eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "test" });
  return { ok: true, id, latencyMs, changed: result.changed };
});

app.post("/admin/api/accounts/bulk", async (req, reply) => {
  const body = (req.body || {}) as any;
  const action = String(body.action || "");
  const ids: string[] = Array.isArray(body.ids) ? body.ids.map(String) : [];
  if (!ids.length) return reply.code(400).send({ error: { message: "ids is required" } });
  let affected = 0;
  for (const id of ids) {
    const acc = accountPool.all().find((a) => a.id === id);
    if (!acc) continue;
    if (action === "enable") { acc.disabled = false; affected++; }
    else if (action === "disable") { acc.disabled = true; affected++; }
    else if (action === "reset") { accountPool.resetCircuitBreaker(id); affected++; }
    else if (action === "reset_stats") { accountPool.resetStats(id); affected++; }
    else if (action === "refresh") { await refreshSingleAccount(id); affected++; }
    else if (action === "delete") {
      accountPool.remove(id);
      await browserHub.closeAccount(id);
      affected++;
    }
  }
  accountPool.save();
  eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "bulk_" + action });
  return { ok: true, action, affected };
});

app.post("/admin/api/accounts/:id/reset", async (req) => {
  const id = String((req.params as any).id || "");
  const count = accountPool.resetCircuitBreaker(id);
  eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "reset" });
  return { ok: true, reset: count };
});

app.post("/admin/api/accounts/reset-all", async () => {
  const count = accountPool.resetCircuitBreaker();
  eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "reset_all" });
  return { ok: true, reset: count };
});

async function refreshSingleAccount(accId: string) {
  const acc = accountPool.all().find((a) => a.id === accId);
  if (!acc) return { ok: false, id: accId, error: "account not found" };
  if (!accountPool.beginCookieRefresh(acc.id)) {
    return { ok: false, id: acc.id, error: "account busy or already refreshing" };
  }
  try {
    const result = await refreshFlowCookies(acc.cookies, acc.proxy);
    if (result.ok) {
      accountPool.replaceCookies(acc.id, result.cookies);
      accountPool.recordCookieRefresh(acc.id, "success");
      accountPool.markAuthFailed(acc.id, false);
      if (result.changed) {
        await browserHub.updateCookies(acc.id, result.cookies).catch(() => {});
      }
      accountPool.save();
      eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "cookie_refresh" });
      return { ok: true, id: acc.id, changed: result.changed };
    }
    accountPool.recordCookieRefresh(acc.id, result.authRequired ? "auth_required" : "error");
    if (result.authRequired) accountPool.markAuthFailed(acc.id, true);
    accountPool.save();
    eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "cookie_refresh" });
    return { ok: false, id: acc.id, authRequired: result.authRequired, error: result.error };
  } finally {
    accountPool.endCookieRefresh(acc.id);
  }
}

app.post("/admin/api/accounts/:id/refresh", async (req, reply) => {
  const id = String((req.params as any).id || "");
  const res = await refreshSingleAccount(id);
  return res.ok ? res : reply.code(400).send(res);
});

app.post("/admin/api/accounts/refresh-all", async () => {
  const results = [];
  for (const acc of accountPool.all()) {
    if (acc.disabled) continue;
    results.push(await refreshSingleAccount(acc.id));
    await new Promise((r) => setTimeout(r, 300 + Math.floor(Math.random() * 400)));
  }
  return { ok: true, results };
});

app.delete("/admin/api/accounts", async (req) => {
  const body = (req.body || {}) as any;
  const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
  for (const id of ids) {
    accountPool.remove(id);
    await browserHub.closeAccount(id);
  }
  if (ids.length) {
    accountPool.save();
    eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "bulk_delete" });
  }
  return { ok: true, removed: ids.length };
});

app.get("/admin/api/gallery", async () => ({ data: listImages(), stats: imageStats() }));

app.delete("/admin/api/gallery/:id", async (req, reply) => {
  const id = String((req.params as any).id || "");
  const ok = await deleteImage(id);
  if (!ok) return reply.code(404).send({ error: { message: "image not found" } });
  eventBus.emitEvent({ type: "gallery", at: Date.now(), action: "delete" });
  return { ok: true };
});

app.post("/admin/api/gallery/clear", async () => {
  const res = await clearAllImages();
  eventBus.emitEvent({ type: "gallery", at: Date.now(), action: "delete" });
  return { ok: true, ...res };
});

app.get("/admin/api/templates", async () => ({ data: templateStore.all() }));

app.post("/admin/api/templates", async (req, reply) => {
  const body = (req.body || {}) as any;
  const prompt = String(body.prompt || "").trim();
  if (!prompt) return reply.code(400).send({ error: { message: "prompt is required" } });
  const tpl = templateStore.add({
    name: String(body.name || "Untitled"),
    prompt,
    model: body.model ? String(body.model) : undefined,
    aspect: body.aspect ? String(body.aspect) : undefined,
    quality: body.quality === "1k" || body.quality === "2k" ? body.quality : undefined,
  });
  eventBus.emitEvent({ type: "templates", at: Date.now() });
  return { ok: true, data: tpl };
});

app.delete("/admin/api/templates/:id", async (req) => {
  const id = String((req.params as any).id || "");
  const ok = templateStore.remove(id);
  if (ok) eventBus.emitEvent({ type: "templates", at: Date.now() });
  return { ok };
});

app.get("/admin/api/system/doctor", async (req) => {
  const mem = process.memoryUsage();
  const snap = accountPool.snapshot();
  const stateCounts: Record<string, number> = {};
  for (const a of snap) stateCounts[a.state] = (stateCounts[a.state] || 0) + 1;
  const checks = [
    {
      name: "Accounts Loaded",
      ok: snap.length > 0,
      detail: `${snap.length} total (${accountPool.eligibleCount()} eligible)`,
    },
    {
      name: "Browser Engine",
      ok: true,
      detail: browserHub.status().connected
        ? `Running (${browserHub.status().activeSlots}/${browserHub.status().maxBrowserSlots} contexts, ${browserHub.status().activeTabs} tabs)`
        : "Idle (lazy start enabled)",
    },
    {
      name: "Outbound Proxy",
      ok: true,
      detail: config.proxyUrl ? config.proxyUrl.replace(/\/\/[^@]+@/, "//***@") : "Direct (no proxy configured)",
    },
    {
      name: "API Auth Key",
      ok: Boolean(config.authKey),
      detail: config.authKey ? "Protected with Bearer token" : "Open (recommended only on localhost)",
    },
    {
      name: "Temp Host Upload",
      ok: true,
      detail: config.tempUploadEnabled
        ? `Enabled (${config.tempUploadProvider}, ${config.tempUploadExpireHours}h target)`
        : "Disabled (toggleable per request)",
    },
    {
      name: "Hosted Media TTL",
      ok: true,
      detail: `${Math.round(config.imageTtlMs / 3600_000)}h (${imageStats().count} files, ${(imageStats().bytes / 1048576).toFixed(1)} MB)`,
    },
  ];
  return {
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    uptimeSec: Math.floor(process.uptime()),
    memory: {
      rssMB: Math.round(mem.rss / 1048576),
      heapUsedMB: Math.round(mem.heapUsed / 1048576),
      heapTotalMB: Math.round(mem.heapTotal / 1048576),
      systemTotalMB: Math.round(os.totalmem() / 1048576),
      systemFreeMB: Math.round(os.freemem() / 1048576),
    },
    loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))),
    browser: browserHub.status(),
    gate: gate.stats(),
    editGate: editGate.stats(),
    stateCounts,
    gallery: imageStats(),
    config: {
      defaultModel: config.defaultModel,
      defaultAspect: config.defaultAspect,
      default2k: config.default2k,
      workersPerAccount: config.workersPerAccount,
      maxConcurrency: config.maxConcurrency,
      maxEditConcurrency: config.maxEditConcurrency,
      maxBrowserSlots: config.maxBrowserSlots,
      cookieRefreshIntervalMin: Math.round(config.cookieRefreshIntervalMs / 60_000),
      tabIdleMin: Math.round(config.tabIdleMs / 60_000),
      chromeIdleCloseMin: Math.round(config.chromeIdleCloseMs / 60_000),
      imageTtlHours: Math.round(config.imageTtlMs / 3600_000),
      tempUploadEnabled: config.tempUploadEnabled,
      tempUploadProvider: config.tempUploadProvider,
      tempUploadExpireHours: config.tempUploadExpireHours,
      blockHeavyResources: config.blockHeavyResources,
      publicBaseUrl: requestBaseUrl(req),
      authEnabled: Boolean(config.authKey),
    },
    checks,
    dataDir: path.resolve(config.imageDir, ".."),
  };
});

app.get("/admin/api/stats", async () => ({
  requests: logStore.summary(),
  accounts: accountPool.snapshot().map((a) => ({
    id: a.id,
    state: a.state,
    success: a.success,
    failure: a.failure,
  })),
}));

app.get("/admin/api/settings", async () => ({
  data: settingsStore.get(),
  defaults: settingsStore.getDefaults(),
}));

app.put("/admin/api/settings", async (req) => {
  const body = (req.body || {}) as Record<string, unknown>;
  const updated = settingsStore.applyPatch(body, true);
  eventBus.emitEvent({ type: "alert", at: Date.now(), level: "info", message: "Settings saved and applied live" });
  return { ok: true, data: updated };
});

app.post("/admin/api/settings/reset", async () => {
  const updated = settingsStore.resetToDefaults();
  eventBus.emitEvent({ type: "alert", at: Date.now(), level: "info", message: "Settings reset to defaults" });
  return { ok: true, data: updated };
});

app.post("/admin/api/system/webhook/test", async (_req, reply) => {
  const url = config.alertWebhookUrl;
  if (!url) return reply.code(400).send({ error: { message: "alertWebhookUrl is not configured" } });
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "flowgoogle2api",
        level: "info",
        text: "flowgoogle2api webhook test alert",
        content: "flowgoogle2api webhook test alert",
        at: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { ok: true };
  } catch (err: any) {
    return reply.code(502).send({ error: { message: String(err?.message || err) } });
  }
});

app.get("/admin/api/system/backup", async (_req, reply) => {
  const date = new Date().toISOString().slice(0, 10);
  return reply
    .header("content-disposition", `attachment; filename="flowgoogle2api-backup-${date}.json"`)
    .header("cache-control", "no-store")
    .type("application/json; charset=utf-8")
    .send({
      version: 3,
      exportedAt: new Date().toISOString(),
      accounts: accountPool.exportData(),
      templates: templateStore.all(),
      settings: settingsStore.get(),
    });
});

app.post("/admin/api/system/restore", async (req, reply) => {
  const body = (req.body || {}) as any;
  let restoredAccounts = 0;
  let restoredTemplates = 0;
  let restoredSettings = false;
  if (Array.isArray(body.accounts)) {
    for (const acc of body.accounts) {
      if (!acc || typeof acc.id !== "string" || !Array.isArray(acc.cookies)) continue;
      accountPool.addOrUpdate({
        id: acc.id,
        email: typeof acc.email === "string" ? acc.email : undefined,
        tags: Array.isArray(acc.tags) ? acc.tags.map(String) : undefined,
        priority: Number.isFinite(Number(acc.priority)) ? Number(acc.priority) : 0,
        disabled: Boolean(acc.disabled),
        cookies: acc.cookies,
        lastCookieRefreshAt: Number(acc.lastCookieRefreshAt) || undefined,
        lastCookieRefreshResult: acc.lastCookieRefreshResult,
      });
      await browserHub.closeAccount(acc.id);
      restoredAccounts++;
    }
    if (restoredAccounts) {
      accountPool.save();
      eventBus.emitEvent({ type: "accounts", at: Date.now(), reason: "restore" });
    }
  }
  if (Array.isArray(body.templates)) {
    templateStore.replaceAll(body.templates);
    restoredTemplates = templateStore.all().length;
    eventBus.emitEvent({ type: "templates", at: Date.now() });
  }
  if (body.settings && typeof body.settings === "object") {
    settingsStore.applyPatch(body.settings, true);
    restoredSettings = true;
  }
  if (!restoredAccounts && !restoredTemplates && !restoredSettings) {
    return reply.code(400).send({ error: { message: "nothing valid found in backup payload" } });
  }
  return { ok: true, restoredAccounts, restoredTemplates, restoredSettings };
});

app.post("/admin/api/logs/clear", async () => {
  logStore.clear();
  return { ok: true };
});

app.get("/admin/api/logs", async (req) => {
  const q = (req.query || {}) as any;
  return logStore.page(Number(q.page || 1), Number(q.size || 20));
});

app.delete("/admin/api/logs", async (req) => {
  const body = (req.body || {}) as any;
  const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
  return { ok: true, removed: logStore.remove(ids) };
});

async function main() {
  settingsStore.setApplyHook((s) => {
    gate.setLimits(s.maxConcurrency, s.maxQueueSize);
    editGate.setLimits(s.maxEditConcurrency, s.maxQueueSize);
    browserHub.setMaxSlots(s.maxBrowserSlots);
  });
  settingsStore.load();
  accountPool.load();
  logStore.load();
  logStore.pruneExpired();
  templateStore.load();
  setInterval(() => logStore.pruneExpired(), 3600_000).unref();

  // Forward critical account alerts to optional webhook (Discord/Slack/generic).
  eventBus.on("event", (ev: AppEvent) => {
    if (ev.type !== "alert" || ev.level === "info" || !config.alertWebhookUrl) return;
    void fetch(config.alertWebhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "flowgoogle2api",
        level: ev.level,
        account: ev.account,
        text: redactSecrets(`[${ev.level.toUpperCase()}] ${ev.message}`),
        content: redactSecrets(`[${ev.level.toUpperCase()}] ${ev.message}`),
        at: new Date(ev.at).toISOString(),
      }),
      signal: AbortSignal.timeout(8_000),
    }).catch(() => {});
  });
  if (!accountPool.count()) {
    app.log.warn("no accounts loaded; add one via the /admin page");
  }
  imageRecovery = sweepDisk().catch((err) => app.log.warn({ err }, "image cleanup failed"));
  sweeper();

  const first = accountPool.all()[0];
  if (first && config.chromePrewarm) {
    new Session(first)
      .mint("IMAGE_GENERATION")
      .then(() => app.log.info("upstream session ready for " + first.id))
      .catch((e) => app.log.error("upstream warmup failed: " + e.message));
  }

  if ((config.tabIdleMs || config.chromeIdleCloseMs) && !config.chromeCdpUrl) {
    setInterval(() => void browserHub.closeIdleTabs(), 60_000).unref();
  }

  // Fold rotating browser cookies back to disk periodically.
  setInterval(async () => {
    for (const acc of accountPool.all()) {
      const cookies = await browserHub.exportCookies(acc.id).catch(() => null);
      if (cookies && cookies.length) accountPool.replaceCookies(acc.id, cookies);
    }
    try {
      accountPool.save();
    } catch (e: any) {
      app.log.warn("failed to persist cookies: " + e.message);
    }
  }, 5 * 60_000).unref();

  // Staggered per-account HTTP cookie rotation (zero Chrome overhead).
  const nextRefreshAt = new Map<string, number>();
  let refreshing = false;
  setInterval(() => {
    if (refreshing) return;
    refreshing = true;
    void (async () => {
      const now = Date.now();
      for (const acc of accountPool.all()) {
        if (acc.disabled) continue;
        const lastRefresh = Number(acc.lastCookieRefreshAt || 0);
        const scheduled = nextRefreshAt.get(acc.id) ?? lastRefresh + config.cookieRefreshIntervalMs;
        if (now < scheduled) continue;

        const jitter = Math.floor((Math.random() * 0.3 - 0.15) * config.cookieRefreshIntervalMs);
        nextRefreshAt.set(acc.id, now + config.cookieRefreshIntervalMs + jitter);

        const res = await refreshSingleAccount(acc.id).catch((error: any) => {
          app.log.warn("Flow cookie refresh failed for " + acc.id + ": " + error.message);
          return null;
        });
        if (res && !res.ok) {
          app.log.warn("Flow cookie refresh failed for " + acc.id + ": " + res.error);
        }
        await new Promise((resolve) => setTimeout(resolve, 600 + Math.floor(Math.random() * 900)));
      }
    })().finally(() => {
      refreshing = false;
    });
  }, 60_000).unref();

  await app.listen({ port: config.port, host: config.host });
  app.log.info("flowgoogle2api listening on " + config.host + ":" + config.port);
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    try {
      accountPool.save();
      accountPool.saveStats();
      await logStore.flush();
      if (config.chromeCdpUrl) await browserHub.closeBotTabs();
      else await browserHub.close();
    } catch {}
    process.exit(0);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
