import { expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import fs from "node:fs";
import path from "node:path";
import { countMessagesTokens, countTokens } from "../src/services/token";

if (process.env.PROXY_REFACTOR_SANDBOX !== "1") throw new Error("Use scripts/test-isolated.ts");
const { chatRouter } = await import("../src/routes/chat");
const { TokenBudgetGuard } = await import("../src/services/tokenBudgetGuard");
const { sessions, sessionStates } = await import("../src/services/sessionStore");
const { getJwtSecret } = await import("../src/services/jwtKey");
const app = new Hono(); app.route("/chat", chatRouter);
let sequence = 0;

async function boundaryFixture(outputAllowance: number, pieces: Array<string | Record<string, any>>, stream: boolean, providerUsage = false, options: { maxTokens?: number; omitDone?: boolean; concurrent?: boolean; failure?: "network" | "json" } = {}) {
  const code = `BUDGET_BOUNDARY_${++sequence}`, studentId = "ST001", now = Math.floor(Date.now() / 1000);
  const key = `${code}:${studentId}`;
  sessions.set(code, { sessionCode: code, startTime: now, createdAt: Date.now(), durationMinutes: 60, aiOption: "chatbot", aiValidityMinutes: 60, defaultTokenBudget: 1000000, allowedStudentIds: new Set([studentId]), promptMode: "standard" });
  sessionStates.set(key, { sessionCode: code, studentId, loginTimestamp: now, hasLoggedIn: true, reassigned: false, tokensConsumed: 0 });
  const jwt = await sign({ sessionCode: code, studentId, loginTime: now, sessionEndTime: now + 3600, aiValidityMinutes: 60, exp: now + 3600 }, getJwtSecret(), "HS256");
  const names = ["ALLOWED_MODES", "CUSTOM_BASE_URL", "CLASSIFIER_API_URL", "MAX_OUTPUT_TOKENS"];
  const before = Object.fromEntries(names.map(name => [name, process.env[name]]));
  process.env.ALLOWED_MODES = "AGENT"; process.env.CUSTOM_BASE_URL = "http://budget-fixture.test/v1"; process.env.MAX_OUTPUT_TOKENS = "8192"; delete process.env.CLASSIFIER_API_URL;
  const originalReserve = TokenBudgetGuard.preReserveTokens.bind(TokenBudgetGuard);
  let inputTokens = 0, upstreamCalls = 0, aborted = false, upstreamMax = 0;
  const reserve = spyOn(TokenBudgetGuard, "preReserveTokens").mockImplementation(async params => {
    inputTokens = params.inputTokens;
    const session = sessions.get(code)!; session.defaultTokenBudget = inputTokens + (options.concurrent ? inputTokens + 8 : outputAllowance); sessions.set(code, session);
    return originalReserve(params);
  });
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    upstreamCalls++;
    if (options.failure === "network") throw new Error("fixture connection failure");
    if (options.failure === "json") return new Response("{malformed");
    const body = JSON.parse(init.body); upstreamMax = body.max_tokens;
    expect(countMessagesTokens(body.messages)).toBe(inputTokens);
    init.signal.addEventListener("abort", () => { aborted = true; });
    const usage = { prompt_tokens: inputTokens + 7, completion_tokens: countTokens(pieces.join("")) + 11, total_tokens: inputTokens + 18 + countTokens(pieces.join("")) };
    if (!body.stream) return Response.json({ choices: [{ message: { role: "assistant", content: pieces.join("") }, finish_reason: "stop" }], ...(providerUsage ? { usage } : {}) });
    const chunks = pieces.map((piece, i) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: typeof piece === "string" ? { content: piece } : piece, finish_reason: null }], ...(providerUsage && i === 0 ? { usage } : {}) }) + '\n\n');
    chunks.push('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + (options.omitDone ? '\n\n' : '\n\ndata: [DONE]\n\n'));
    return new Response(new ReadableStream({ start(controller) {
      const enqueue = () => { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close(); };
      if (options.concurrent) setTimeout(enqueue, 30); else enqueue();
    } }), { headers: { "Content-Type": "text/event-stream" } });
  }) as typeof fetch;
  try {
    const request = () => app.request("/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json", "x-client-type": "quatmo-code" }, body: JSON.stringify({ requestId: `REQ-${code}`, stream, ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}), messages: [{ role: "user", content: "Explain a Python loop." }] }) });
    const response = await request();
    const second = options.concurrent ? request() : undefined;
    const raw = await response.text();
    const secondResponse = await second;
    const secondRaw = secondResponse ? await secondResponse.text() : undefined;
    const frames = stream ? raw.split(/\r?\n/).filter(line => line.startsWith("data: ") && line !== "data: [DONE]").map(line => JSON.parse(line.slice(6))) : [JSON.parse(raw)];
    const content = stream ? frames.map(frame => frame.choices?.[0]?.delta?.content || "").join("") : frames[0].choices?.[0]?.message?.content;
    const usageFrames = frames.filter(frame => frame.usage);
    const limitFrames = frames.filter(frame => frame.choices?.[0]?.finish_reason === "length");
    let log: any;
    for (let i = 0; i < 100; i++) {
      const logPath = path.resolve("logs/sessions", code, `${studentId}.json`);
      if (fs.existsSync(logPath)) { log = JSON.parse(fs.readFileSync(logPath, "utf8"))[0]; if (log) break; }
      if (options.failure || outputAllowance <= 0) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return { status: response.status, raw, frames, content, usageFrames, limitFrames, log, inputTokens, upstreamMax, aborted, upstreamCalls, secondStatus: secondResponse?.status, secondRaw, consumed: sessionStates.get(key)?.tokensConsumed, budget: sessions.get(code)!.defaultTokenBudget };
  } finally {
    reserve.mockRestore(); globalThis.fetch = oldFetch;
    for (const name of names) { if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]; }
    sessions.delete(code); sessionStates.delete(key);
  }
}

for (const stream of [true, false]) {
  test(`AF-28 ${stream ? "SSE" : "JSON"}: exactly fitting output is delivered with consistent usage`, async () => {
    const output = " token".repeat(8);
    expect(countTokens(output)).toBe(8);
    const r = await boundaryFixture(8, [output], stream);
    expect(r.status).toBe(200); expect(r.content).toBe(output);
    expect(r.usageFrames).toHaveLength(1);
    expect(r.usageFrames[0].usage).toEqual({ prompt_tokens: r.inputTokens, completion_tokens: 8, total_tokens: r.inputTokens + 8 });
    expect(r.consumed).toBe(r.budget); expect(r.log.tokensConsumedTotal).toBe(r.inputTokens + 8); expect(r.log.output).toBe(output);
  });
  test(`AF-28 ${stream ? "SSE" : "JSON"}: one excess token is cut before delivery, usage and log agree`, async () => {
    const r = await boundaryFixture(8, [" token".repeat(9)], stream, true);
    expect(r.content).toBe(" token".repeat(8)); expect(countTokens(r.content)).toBe(8);
    expect(r.upstreamMax).toBe(8); expect(r.limitFrames.length).toBeGreaterThan(0);
    expect(r.usageFrames).toHaveLength(1);
    expect(r.usageFrames[0].usage).toEqual({ prompt_tokens: r.inputTokens, completion_tokens: 8, total_tokens: r.inputTokens + 8 });
    expect(r.consumed).toBe(r.budget); expect(r.log.output).toBe(r.content); expect(r.log.tokensConsumedTotal).toBe(r.inputTokens + 8);
    expect(r.log.finishReason).toBe("length"); expect(r.log.stopReason).toBe("token_budget");
    expect(r.usageFrames[0].usage_source).toBe("proxy_tokenizer");
    expect(r.usageFrames[0].provider_usage.total_tokens).toBe(r.inputTokens + 27);
    expect(r.log.providerUsage).toEqual(r.usageFrames[0].provider_usage);
    if (stream) { expect(r.aborted).toBe(true); expect(r.raw.match(/data: \[DONE\]/g)).toHaveLength(1); }
  });
}

test("AF-28 SSE: subword chunks are counted together and do not stop early", async () => {
  const pieces = ["hel", "lo", " wor", "ld", "."];
  const output = pieces.join("");
  const r = await boundaryFixture(countTokens(output) + 1, pieces, true);
  expect(r.content).toBe(output); expect(r.limitFrames).toHaveLength(0);
  expect(r.usageFrames.at(-1).usage.total_tokens).toBe(r.inputTokens + countTokens(output));
});

test("AF-28 SSE: a large Vietnamese/emoji chunk stays a valid prefix within the ceiling", async () => {
  const output = "Tiếng Việt 👩‍💻 xin chào thế giới. ".repeat(12);
  const r = await boundaryFixture(17, [output], true);
  expect(output.startsWith(r.content)).toBe(true); expect(r.content).not.toContain("\uFFFD");
  expect(countTokens(r.content)).toBeLessThanOrEqual(17); expect(r.content.length).toBeGreaterThan(0);
  expect(r.usageFrames.at(-1).usage.completion_tokens).toBe(countTokens(r.content));
  expect(r.log.output).toBe(r.content);
});

test("AF-28 SSE: reasoning aliases cannot bypass the budget or leak uncut text", async () => {
  for (const field of ["reasoning_content", "reasoning", "thinking"]) {
    const r = await boundaryFixture(8, [{ [field]: " token".repeat(9), content: "must not be sent" }], true);
    expect(r.content).toBe("*Thinking:*\n> " + " token".repeat(8));
    expect(r.raw).not.toContain("must not be sent");
    expect(r.frames.every(frame => !frame.choices?.[0]?.delta?.[field])).toBe(true);
    expect(r.usageFrames[0].usage.completion_tokens).toBe(8);
    expect(r.log.output).toBe(" token".repeat(8));
  }
});

test("AF-28 SSE: oversized native tool arguments are stopped without a partial tool chunk", async () => {
  const call = { index: 0, id: "call_fixture", type: "function", function: { name: "python", arguments: " token".repeat(9) } };
  const r = await boundaryFixture(4, [{ tool_calls: [call] }], true);
  expect(r.frames.some(frame => frame.choices?.[0]?.delta?.tool_calls)).toBe(false);
  expect(r.usageFrames[0].usage.completion_tokens).toBe(0);
  expect(r.log.stopReason).toBe("token_budget"); expect(r.aborted).toBe(true);
  const exact = await boundaryFixture(countTokens(call.function.name + call.function.arguments), [{ tool_calls: [call] }], true);
  expect(exact.frames.some(frame => frame.choices?.[0]?.delta?.tool_calls)).toBe(true);
  expect(exact.usageFrames[0].usage.completion_tokens).toBe(countTokens(call.function.name + call.function.arguments));
});

test("AF-28 SSE: a request output cap below quota reports max_output_tokens", async () => {
  const r = await boundaryFixture(20, [" token".repeat(9)], true, false, { maxTokens: 4 });
  expect(r.content).toBe(" token".repeat(4)); expect(r.upstreamMax).toBe(4);
  expect(r.log.stopReason).toBe("max_output_tokens"); expect(r.consumed).toBe(r.inputTokens + 4);
});

test("AF-28 SSE: EOF without DONE still commits and emits one terminal usage", async () => {
  const r = await boundaryFixture(20, ["hello"], true, false, { omitDone: true });
  expect(r.content).toBe("hello"); expect(r.usageFrames).toHaveLength(1);
  expect(r.usageFrames[0].usage.total_tokens).toBe(r.consumed);
  expect(r.raw.match(/data: \[DONE\]/g)).toHaveLength(1);
});

test("AF-28: input that cannot fit is rejected before upstream, for JSON and SSE", async () => {
  for (const stream of [false, true]) {
    const r = await boundaryFixture(0, ["unused"], stream);
    expect(r.status).toBe(402); expect(r.upstreamCalls).toBe(0); expect(r.consumed).toBe(0);
  }
});

test("AF-28: upstream connection or malformed JSON refunds the input reservation", async () => {
  for (const failure of ["network", "json"] as const) {
    const r = await boundaryFixture(8, [], false, false, { failure });
    expect(r.status).toBe(502); expect(r.consumed).toBe(0);
  }
});

test("AF-28 SSE: concurrent turns cannot spend the same student's remaining output quota", async () => {
  const r = await boundaryFixture(8, [" token".repeat(8192)], true, false, { concurrent: true });
  expect(r.upstreamCalls).toBe(1); expect(r.secondStatus).toBe(402);
  expect(r.secondRaw).toContain("BUDGET_EXCEEDED");
  expect(r.usageFrames[0].usage.total_tokens).toBe(r.budget);
  expect(r.consumed).toBe(r.budget); expect(countTokens(r.content)).toBe(r.inputTokens + 8);
});

test("AF-28 SSE: legacy delta.text is clipped by the same quota", async () => {
  const r = await boundaryFixture(8, [{ text: " token".repeat(9) }], true);
  expect(r.content).toBe(" token".repeat(8));
  expect(r.frames.every(frame => !frame.choices?.[0]?.delta?.text)).toBe(true);
  expect(r.usageFrames[0].usage.completion_tokens).toBe(8);
});

test("AF-28 SSE: literal tokenizer control strings cannot bypass counting or crash truncation", async () => {
  const r = await boundaryFixture(4, ["<|endoftext|>".repeat(3)], true);
  expect(r.limitFrames.length).toBeGreaterThan(0);
  expect(r.usageFrames[0].usage.completion_tokens).toBeLessThanOrEqual(4);
  expect(r.log.status).toBe("completed");
  expect(r.log.output).toBe(r.content);
});
