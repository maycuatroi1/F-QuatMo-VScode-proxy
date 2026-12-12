import { expect, test } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import fs from "node:fs";
import path from "node:path";
import { ASSISTANT_SYSTEM_INSTRUCTION } from "../src/services/safetyGuard";

if (process.env.PROXY_REFACTOR_SANDBOX !== "1") throw new Error("Use scripts/test-isolated.ts");
const { chatRouter } = await import("../src/routes/chat");
const { sessionAuthRouter } = await import("../src/routes/sessionAuth");
const { getJwtSecret } = await import("../src/services/jwtKey");
const app = new Hono(); app.route("/chat", chatRouter); app.route("/session", sessionAuthRouter);

test("AF-05: empty user text is rejected before guard, upstream or usage writes", async () => {
  const previousMode = process.env.ALLOWED_MODES;
  const oldFetch = globalThis.fetch;
  process.env.ALLOWED_MODES = "AGENT";
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("Unexpected outbound request"); }) as typeof fetch;
  const jwt = await sign({ studentId: "EMPTY_PROMPT", type: "user", exp: Math.floor(Date.now() / 1000) + 600 }, getJwtSecret(), "HS256");
  try {
    for (const content of ["", " \n\t", [{ type: "text", text: "  " }]]) {
      const response = await app.request("/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json", "x-client-type": "quatmo-code" }, body: JSON.stringify({ messages: [{ role: "user", content }] }) });
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe("EMPTY_PROMPT");
    }
    expect(calls).toBe(0);
    expect(fs.existsSync(path.resolve("logs/guests/EMPTY_PROMPT.json"))).toBe(false);
  } finally {
    globalThis.fetch = oldFetch;
    if (previousMode === undefined) delete process.env.ALLOWED_MODES; else process.env.ALLOWED_MODES = previousMode;
  }
});

test("INPUT-28: shared instruction defers code generation to the active tutoring policy", () => {
  expect(ASSISTANT_SYSTEM_INSTRUCTION).not.toContain("provide clean, working code directly");
  expect(ASSISTANT_SYSTEM_INSTRUCTION).toContain("active tutoring policy");
});

test("AF-30/RECOV-08: a disconnected or broken stream records interruption and preserves supplied request ID", async () => {
  const names = ["ALLOWED_MODES", "CUSTOM_BASE_URL", "CLASSIFIER_API_URL"];
  const before = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const oldFetch = globalThis.fetch;
  process.env.ALLOWED_MODES = "AGENT"; process.env.CUSTOM_BASE_URL = "http://stream-fixture.test/v1"; delete process.env.CLASSIFIER_API_URL;
  try {
    for (const kind of ["client_disconnected", "upstream_stream_error"] as const) {
      const studentId = `STREAM_${kind.toUpperCase()}`;
      const jwt = await sign({ studentId, type: "user", exp: Math.floor(Date.now() / 1000) + 600 }, getJwtSecret(), "HS256");
      let timer: ReturnType<typeof setTimeout> | undefined;
      let upstreamAborted = false;
      globalThis.fetch = (async (_url: any, options: any) => {
        options.signal.addEventListener("abort", () => { upstreamAborted = true; });
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ delta: { content: "partial fixture" }, finish_reason: null }] }) + '\n\n'));
          if (kind === "upstream_stream_error") timer = setTimeout(() => controller.error(new Error("fixture disconnect")), 20);
        }, cancel() { clearTimeout(timer); } }), { headers: { "Content-Type": "text/event-stream" } });
      }) as typeof fetch;
      const response = await app.request("/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json", "x-client-type": "quatmo-code" }, body: JSON.stringify({ requestId: `REQ-${kind}`, stream: true, messages: [{ role: "user", content: "Explain a while loop." }] }) });
      if (kind === "client_disconnected") { const reader = response.body!.getReader(); await reader.read(); await reader.cancel(); }
      else await response.text();
      let saved: any;
      for (let i = 0; i < 100; i++) {
        const file = path.resolve("logs/guests", `${studentId}.json`);
        if (fs.existsSync(file)) { saved = JSON.parse(fs.readFileSync(file, "utf8"))[0]; if (saved) break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(saved).toMatchObject({ requestId: `REQ-${kind}`, status: "interrupted", interruptionReason: kind, error: { code: "STREAM_INTERRUPTED" } });
      if (kind === "client_disconnected") expect(upstreamAborted).toBe(true);
    }
  } finally {
    globalThis.fetch = oldFetch;
    for (const name of names) { if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]; }
  }
});

test("EV-12: invalid JSONL rejects the entire upload before any artifact is written", async () => {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await sign({ sessionCode: "BAD_JSONL", studentId: "ST001", exp: now + 600 }, getJwtSecret(), "HS256");
  for (const [name, content] of [
    ["events.jsonl", '{"timestamp":1700000000000,"type":"save"}\n{broken}\n'],
    ["ai_interactions.jsonl", '{"type":"chat_request","payload":{"prompt":"missing timestamp"}}\n'],
    ["events.jsonl", '{"timestamp":1700000000000}\n'],
    ["events.jsonl", '[1,2,3]\n'],
  ]) {
    const response = await app.request("/session/upload-logs", { method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" }, body: JSON.stringify({ files: [{ relativePath: "safe.txt", content: "must not be partially saved" }, { relativePath: `exam_records/R/${name}`, content }] }) });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain(name);
    expect(fs.existsSync(path.resolve("logs/sessions/BAD_JSONL/ST001"))).toBe(false);
  }
});
