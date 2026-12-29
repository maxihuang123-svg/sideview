import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { serviceUrl } from "./serviceUrl.js";
import type { ControlCommand, TranslatorConfigUpdate } from "../shared/types.js";
import type { CompanionEngine } from "./engine.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function resolveClientDistDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const compiledCandidate = path.resolve(here, "../client");
  if (
    fs.existsSync(path.join(compiledCandidate, "index.html")) &&
    fs.existsSync(path.join(compiledCandidate, "assets"))
  ) {
    return compiledCandidate;
  }
  return path.resolve(here, "../../dist/client");
}

const MAX_JSON_BODY_BYTES = 32 * 1024;
const MAX_TRACE_BODY_BYTES = 512 * 1024;
const PORT_FALLBACK_ATTEMPTS = 25;

class BodyTooLargeError extends Error {}

/**
 * Oversized bodies are read to the end without being kept: answering mid-upload would leave the client's
 * reused connection out of step. A sender that goes far beyond the limit is simply disconnected.
 */
function readBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total <= maxBytes) {
        chunks.push(chunk);
        return;
      }
      chunks = [];
      if (total > maxBytes * 32) {
        reject(new BodyTooLargeError("Body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (total > maxBytes) reject(new BodyTooLargeError("Body too large"));
      else resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const raw = (await readBody(req, MAX_JSON_BODY_BYTES)).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function parseAllowedHosts(extra?: string[]): Set<string> {
  const set = new Set<string>();
  const envRaw = process.env.SIDEVIEW_ALLOWED_HOSTS ?? "";
  for (const item of [...envRaw.split(","), ...(extra ?? [])]) {
    const clean = item.trim().toLowerCase().replace(/:\d+$/, "");
    if (clean) set.add(clean);
  }
  return set;
}

function extractHostname(hostHeader: string): string | null {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isAllowedHost(req: http.IncomingMessage, allowedExtra: Set<string>): boolean {
  const hostHeader = req.headers.host;
  if (!hostHeader || /[@\\/?#\s]/.test(hostHeader)) return false;
  const hostname = extractHostname(hostHeader);
  if (!hostname) return false;
  return LOCAL_HOSTNAMES.has(hostname) || allowedExtra.has(hostname);
}

/** An embedded app on a different local port is also a different origin.
 * Allow native clients (CLI, OTLP) without browser fetch metadata.
 */
function isForeignOrigin(req: http.IncomingMessage, allowedExtra: Set<string>): boolean {
  const origin = req.headers.origin;
  const site = req.headers["sec-fetch-site"];
  if (site === "cross-site" || site === "same-site") return true;
  if (!origin) return false;
  try {
    const url = new URL(origin);
    const protocol = allowedExtra.has(url.hostname) ? url.protocol : "http:";
    return !["https:", "http:"].includes(protocol) ||
      origin !== new URL(`${protocol}//${req.headers.host}`).origin;
  } catch {
    return true;
  }
}

/** HTTP headers only allow plain ASCII on a single line. */
function toHeaderValue(text: string): string {
  return text.replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, 200) || "Snapshot unavailable";
}

async function handleTraces(
  engine: CompanionEngine,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const contentType = (req.headers["content-type"] ?? "").toLowerCase();
  const unsupported = {
    error: "Sideview reads OTLP traces as JSON. Set OTEL_EXPORTER_OTLP_PROTOCOL=http/json in your app.",
  };

  let body: Buffer;
  try {
    body = await readBody(req, MAX_TRACE_BODY_BYTES);
    if (req.headers["content-encoding"] === "gzip") {
      body = gunzipSync(body, { maxOutputLength: MAX_TRACE_BODY_BYTES });
    }
  } catch (err) {
    const tooLarge = err instanceof BodyTooLargeError || (err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE";
    sendJson(res, tooLarge ? 413 : 400, { error: tooLarge ? "Trace batch is larger than 512 KB" : "Unreadable trace body" });
    return;
  }

  if (contentType.includes("protobuf")) {
    sendJson(res, 415, unsupported);
    return;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString("utf8") || "{}");
  } catch {
    if (contentType.includes("json")) sendJson(res, 400, { error: "Trace body is not valid JSON" });
    else sendJson(res, 415, unsupported);
    return;
  }
  engine.ingestOtlpTraces(payload);
  sendJson(res, 200, { partialSuccess: {} });
}

function listenOnce(server: http.Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address();
      resolve(addr && typeof addr === "object" ? addr.port : port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

/** Tries the requested port, then the next few, then any free one. Only "port in use" triggers a retry. */
async function listenWithFallback(
  server: http.Server,
  port: number,
  host: string,
  strictPort: boolean
): Promise<number> {
  const candidates = [port];
  if (port > 0 && !strictPort) {
    for (let offset = 1; offset <= PORT_FALLBACK_ATTEMPTS && port + offset <= 65535; offset++) {
      candidates.push(port + offset);
    }
    candidates.push(0);
  }
  for (const [index, candidate] of candidates.entries()) {
    try {
      return await listenOnce(server, candidate, host);
    } catch (err) {
      const inUse = (err as NodeJS.ErrnoException).code === "EADDRINUSE";
      if (!inUse || index === candidates.length - 1) throw err;
    }
  }
  throw new Error("No free port found");
}

export async function listLocalOllamaModels(host: string): Promise<{ reachable: boolean; models: string[] }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 900);
  try {
    const res = await fetch(`${serviceUrl(host, true)}/api/tags`, {
      redirect: "error",
      signal: controller.signal,
    });
    if (!res.ok) return { reachable: false, models: [] };
    const data = (await res.json()) as { models?: Array<{ name?: string }> };
    const models = (data.models ?? [])
      .map((m) => m.name)
      .filter((n): n is string => typeof n === "string" && n.length > 0);
    return { reachable: true, models };
  } catch {
    return { reachable: false, models: [] };
  } finally {
    clearTimeout(timer);
  }
}

export interface SideviewHttpServer {
  server: http.Server;
  url: string;
  port: number;
  /** The originally requested port, set only when it was busy and another one was used. */
  fellBackFromPort?: number;
  close(): Promise<void>;
}

export async function startSideviewServer(options: {
  engine: CompanionEngine;
  host?: string;
  port: number;
  strictPort?: boolean;
  allowedHosts?: string[];
  onDemoTrigger?: (action: "next" | "restart") => Promise<void>;
}): Promise<SideviewHttpServer> {
  const host = options.host ?? "127.0.0.1";
  const allowedExtra = options.engine.demoMode ? new Set<string>() : parseAllowedHosts(options.allowedHosts);
  const clientDistDir = resolveClientDistDir();
  const sseClients = new Set<http.ServerResponse>();

  const server = http.createServer(async (req, res) => {
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-src http: https:; frame-ancestors 'self'; form-action 'self'; object-src 'none'; base-uri 'none'");
    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url ?? "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: "Invalid request URL" });
      return;
    }
    const pathname = reqUrl.pathname;

    if (!isAllowedHost(req, allowedExtra)) {
      sendJson(res, 403, {
        error: "Sideview only accepts local Host headers (set SIDEVIEW_ALLOWED_HOSTS for tunnels)",
      });
      return;
    }

    if (pathname.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
    const origin = req.headers.origin;
    const foreignOrigin = isForeignOrigin(req, allowedExtra);
    if (origin && !foreignOrigin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    }

    if (req.method === "OPTIONS") {
      res.writeHead(foreignOrigin ? 403 : 204);
      res.end();
      return;
    }

    if ((pathname.startsWith("/api/") || pathname === "/v1/traces") && foreignOrigin) {
      sendJson(res, 403, { error: "Open the Sideview API from the same origin" });
      return;
    }

    if (pathname === "/api/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          projectName: options.engine.projectName,
          demoMode: options.engine.demoMode,
        })
      );
      return;
    }

    if (pathname === "/api/state" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(options.engine.getState()));
      return;
    }

    if (pathname === "/api/node-snippet" && req.method === "GET") {
      const file = reqUrl.searchParams.get("file") ?? "";
      const snippet = options.engine.readNodeSnippet(file);
      if (!snippet) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Snippet unavailable" }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(snippet));
      return;
    }

    if (options.engine.demoMode && ["/api/ollama-models", "/api/settings/translator", "/v1/traces"].includes(pathname)) {
      sendJson(res, 403, { error: "External integrations are off in the simulated demo." });
      return;
    }

    if (pathname === "/api/ollama-models" && req.method === "GET") {
      const targetHost =
        reqUrl.searchParams.get("host") ||
        options.engine.getState().translator.ollamaHost ||
        "http://127.0.0.1:11434";
      const result = await listLocalOllamaModels(targetHost);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(result));
      return;
    }

    if (pathname === "/api/settings/translator" && req.method === "POST") {
      try {
        const body = (await readJsonBody(req)) as TranslatorConfigUpdate;
        const nextState = options.engine.updateTranslatorConfig(body);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(nextState));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Invalid translator config" }));
      }
      return;
    }

    if (pathname === "/api/demo" && req.method === "POST" && options.onDemoTrigger) {
      try {
        const body = (await readJsonBody(req)) as { action?: "next" | "restart" };
        if (body.action !== "next" && body.action !== "restart") throw new Error("Unknown demo step");
        await options.onDemoTrigger(body.action);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(options.engine.getState()));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Demo action failed" }));
      }
      return;
    }

    if (pathname === "/api/events" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        Connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify(options.engine.getState())}\n\n`);

      sseClients.add(res);
      const unsubscribe = options.engine.subscribe((state) => {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify(state)}\n\n`);
        }
      });

      const heartbeat = setInterval(() => {
        if (!res.writableEnded) {
          res.write(`: ping\n\n`);
        }
      }, 20_000);
      heartbeat.unref();

      req.on("close", () => {
        clearInterval(heartbeat);
        unsubscribe();
        sseClients.delete(res);
      });
      return;
    }

    if (pathname === "/v1/traces" && req.method === "POST") {
      if (!options.engine.tracesEnabled) {
        req.resume();
        sendJson(res, 403, { error: "Start Sideview with --traces to accept OTLP data." });
        return;
      }
      await handleTraces(options.engine, req, res);
      return;
    }

    if (pathname === "/api/preview/snapshot" || pathname.startsWith("/api/preview/snapshot/")) {
      if (foreignOrigin) {
        sendJson(res, 403, { error: "Snapshots are only available to Sideview itself" });
        return;
      }

      const slot = pathname.slice("/api/preview/snapshot/".length);
      if (!slot && req.method === "POST") {
        req.resume();
        const result = await options.engine.capturePreviewSnapshot();
        sendJson(
          res,
          200,
          options.engine.getState(),
          result.ok ? {} : { "X-Sideview-Snapshot-Error": toHeaderValue(result.reason ?? "") }
        );
        return;
      }

      const file =
        req.method === "GET" && (slot === "before" || slot === "after")
          ? options.engine.getSnapshotFilePath(slot)
          : null;
      try {
        if (!file) throw new Error("No snapshot");
        const image = fs.readFileSync(file);
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
        res.end(image);
      } catch {
        sendJson(res, 404, { error: "Snapshot not found" });
      }
      return;
    }

    if (pathname === "/api/control" && req.method === "POST") {
      try {
        const body = (await readJsonBody(req)) as ControlCommand;
        const nextState = await options.engine.applyControl(body);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(nextState));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Invalid control payload" }));
      }
      return;
    }

    const requestedRel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const safePath = path.normalize(path.join(clientDistDir, requestedRel));
    const targetFile =
      safePath.startsWith(clientDistDir + path.sep) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()
        ? safePath
        : path.join(clientDistDir, "index.html");

    if (!fs.existsSync(targetFile)) {
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Sideview UI is not built yet. Run `npm run build` first.");
      return;
    }

    const ext = path.extname(targetFile).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
    });
    fs.createReadStream(targetFile).pipe(res);
  });

  const actualPort = await listenWithFallback(server, options.port, host, options.strictPort === true);
  options.engine.setSelfPort(actualPort);

  const url = `http://localhost:${actualPort}`;
  return {
    server,
    url,
    port: actualPort,
    ...(options.port > 0 && actualPort !== options.port ? { fellBackFromPort: options.port } : {}),
    close: async () => {
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
