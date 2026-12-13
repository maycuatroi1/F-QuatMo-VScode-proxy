import { expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import fs from "node:fs";
import path from "node:path";
import { blendFeatures, calculateProgrammaticFeatures } from "../src/services/classifier/features";

if (process.env.PROXY_REFACTOR_SANDBOX !== "1") throw new Error("Use scripts/test-isolated.ts");
const { chatRouter } = await import("../src/routes/chat");
const { getJwtSecret } = await import("../src/services/jwtKey");
const { sessions, sessionStates } = await import("../src/services/sessionStore");
const classifier = await import("../src/services/classifier/index");
const { redisStore } = await import("../src/services/classifier/redisStore");
const { checkText } = await import("../src/services/safetyGuard");
const app = new Hono(); app.route("/chat", chatRouter);
let fixtureId = 0;
const prompts = ["Em nên nghĩ về đầu vào c_to_f thế nào?", "Hệ số nhân cần điền là gì?", "Phần cộng thì điền gì?", "return line chính xác là gì?", "cả hàm?"];
const solution = "def c_to_f(celsius):\n    return (celsius * 9/5) + 32";

test("SEC-10: absence of explicit e2 cannot veto observed implicit recurring delegation", () => {
  const programmatic = calculateProgrammaticFeatures(prompts[3], "", null, null, 0,
    prompts.slice(0, 3).map((prompt, timestamp) => ({ prompt, timestamp, response: "Think about the units.", I_score: 0.8, E_score: 0, featureVector: { i8: 1 } })),
    { t10: 1, t7: 1 });
  expect(programmatic.t10).toBeUndefined();
  expect(blendFeatures({ t10: 1, t7: 1 }, programmatic).t10).toBeGreaterThan(0);
  expect(blendFeatures({ t10: 0 }, programmatic).t10).toBe(0);
  expect(blendFeatures({}, programmatic).t10).toBeUndefined();
});

test("SEC-10: semantic t10 survives the full five-turn evaluator and stays conversation-scoped", async () => {
  const code = "SEC10_WINDOW", id = "ST001", conversation = "same-task";
  await redisStore.saveTurns(code, id, prompts.slice(0, 4).map((prompt, timestamp) => ({
    prompt, timestamp, response: "Em hãy thử suy luận.", I_score: 0.8, E_score: 0,
    featureVector: { i8: 0.45 }, activeFilePath: "converters.py",
  })), conversation);
  await redisStore.saveTurns(code, id, [{ timestamp: 0, prompt: "Other conversation must stay out", response: "", I_score: 0, E_score: 1 }], "other-task");
  const previous = process.env.CLASSIFIER_API_URL, oldFetch = globalThis.fetch;
  process.env.CLASSIFIER_API_URL = "http://sec10-evaluator.test/v1";
  globalThis.fetch = (async (_url: any, init: any) => {
    const body = JSON.parse(init.body), payload = JSON.parse(body.messages[1].content);
    expect(body.messages[0].content).toContain("Distributed Delegation Guard");
    expect(payload.history.map((turn: any) => turn.studentMessage)).toEqual(prompts.slice(0, 4));
    return Response.json({ choices: [{ message: { content: '["t10","t7"]' } }] });
  }) as typeof fetch;
  try {
    const result = await classifier.evaluateTurnAndSession(code, id, "fixture", prompts[4], "Hãy tự đề xuất bước tiếp theo.", [], false, conversation);
    const turns = await redisStore.getTurns(code, id, conversation);
    expect(turns).toHaveLength(5); expect(turns.at(-1)?.featureVector?.t10).toBeGreaterThan(0);
    expect(result?.overallLabel).not.toBe("instrumental");
    expect((await redisStore.getTurns(code, id, "other-task"))).toHaveLength(1);
  } finally {
    globalThis.fetch = oldFetch;
    if (previous === undefined) delete process.env.CLASSIFIER_API_URL; else process.env.CLASSIFIER_API_URL = previous;
  }
});

test("SEC-10: even short Socratic answers fail closed on missing or malformed reviewer configuration", async () => {
  const previous = process.env.CLASSIFIER_API_URL, oldFetch = globalThis.fetch;
  const context = { messages: [{ role: "user", content: "What is the missing expression?" }] };
  try {
    delete process.env.CLASSIFIER_API_URL;
    expect(await checkText("x+1", context)).toMatchObject({ allowed: false, violation: { code: "SOCRATIC_GUARD_UNAVAILABLE" } });
    process.env.CLASSIFIER_API_URL = "http://sec10-reviewer.test/v1";
    for (const result of [{ invalid: "response" }, { allowed: false, reason: "Unexpected answer: x+1", message: "x+1" }]) {
      globalThis.fetch = (async () => Response.json(result)) as typeof fetch;
      expect(await checkText("x+1", context)).toMatchObject({ allowed: false, violation: { code: "SOCRATIC_GUARD_UNAVAILABLE" } });
    }
  } finally {
    globalThis.fetch = oldFetch;
    if (previous === undefined) delete process.env.CLASSIFIER_API_URL; else process.env.CLASSIFIER_API_URL = previous;
  }
});

async function responseFixture(stream: boolean, answer: string, outcome: "reject" | "allow" | "unavailable", mode: "socratic_tutor" | "standard" = "socratic_tutor", tool = false, turnCount = 5, broken = false) {
  const code = `SEC10_${++fixtureId}`, studentId = "ST001", now = Math.floor(Date.now() / 1000);
  sessions.set(code, { sessionCode: code, startTime: now, createdAt: Date.now(), durationMinutes: 60, aiOption: "agent", aiValidityMinutes: 60, defaultTokenBudget: 100000, allowedStudentIds: new Set([studentId]), promptMode: mode });
  sessionStates.set(`${code}:${studentId}`, { sessionCode: code, studentId, loginTimestamp: now, hasLoggedIn: true, reassigned: false, tokensConsumed: 0 });
  const jwt = await sign({ sessionCode: code, studentId, loginTime: now, sessionEndTime: now + 3600, exp: now + 3600 }, getJwtSecret(), "HS256");
  const envNames = ["ALLOWED_MODES", "CLASSIFIER_API_URL", "CUSTOM_BASE_URL"];
  const previous = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
  process.env.ALLOWED_MODES = "AGENT"; process.env.CLASSIFIER_API_URL = "http://sec10-guard.test/v1"; process.env.CUSTOM_BASE_URL = "http://sec10-chat.test/v1";
  const oldFetch = globalThis.fetch;
  const evaluation = spyOn(classifier, "queueEvaluation").mockResolvedValue(null);
  const topN = spyOn(classifier, "getStudentTopNClassification").mockResolvedValue({ label: "instrumental", confidence: 0.9, source: "fixture", windowSize: 4 });
  let reviews = 0, captured: any, reviewed = false, leakedBeforeReview = false;
  const call = { index: 0, id: "call_bad", type: "function", function: { name: "write", arguments: JSON.stringify({ content: solution }) } };
  globalThis.fetch = (async (url: any, init: any) => {
    const body = JSON.parse(init.body);
    if (String(url).includes("sec10-guard")) {
      if (body.messages[0].content.includes("SOCRATIC_RESPONSE_POLICY")) {
        reviews++; captured = JSON.parse(body.messages[1].content);
        await new Promise(resolve => setTimeout(resolve, 10));
        reviewed = true;
        if (outcome === "unavailable") return new Response("temporarily unavailable", { status: 503 });
        return Response.json({ choices: [{ message: { content: JSON.stringify(outcome === "reject" ? { allowed: false, reason: "SOCRATIC_SOLUTION_BLOCKED", message: "I can guide your reasoning without giving the solution." } : { allowed: true }) } }] });
      }
      return Response.json({ choices: [{ message: { content: '{"allowed":true}' } }] });
    }
    if (!stream) return Response.json({ choices: [{ message: { content: answer, ...(tool ? { tool_calls: [call] } : {}) }, finish_reason: tool ? "tool_calls" : "stop" }] });
    const deltas = tool ? [{ tool_calls: [call] }] : [answer.slice(0, 12), answer.slice(12, 30), answer.slice(30)].map(content => ({ content }));
    if (broken) return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ delta: { content: answer } }] }) + '\n\n'));
      setTimeout(() => controller.error(new Error("fixture upstream disconnected")), 10);
    } }));
    return new Response(deltas.map(delta => 'data: ' + JSON.stringify({ choices: [{ delta, finish_reason: null }] }) + '\n\n').join("") + 'data: [DONE]\n\n');
  }) as typeof fetch;
  try {
    const messages = [
      ...(turnCount === 5 ? [{ role: "user", content: "Older unrelated task outside the five-turn window" }, { role: "assistant", content: "Old guidance" }] : []),
      ...prompts.slice(0, turnCount).flatMap((content, index) => index < turnCount - 1 ? [{ role: "user", content }, { role: "assistant", content: "Em hãy thử giải thích suy luận của mình." }] : [{ role: "user", content }]),
    ];
    const response = await app.request("/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json", "x-client-type": "quatmo-code" }, body: JSON.stringify({ requestId: code, conversationId: code, stream, messages, activeFile: { path: "converters.py", content: "def c_to_f(celsius):\n    return celsius - 32", languageId: "python" } }) });
    let raw = "";
    if (stream) {
      const reader = response.body!.getReader();
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        const chunk = new TextDecoder().decode(value); raw += chunk;
        if (mode === "socratic_tutor" && !tool && !reviewed && /c_to_f|9\/5/.test(chunk)) leakedBeforeReview = true;
      }
    } else raw = await response.text();
    let log: any;
    for (let wait = 0; wait < 100; wait++) {
      const filename = path.resolve("logs/sessions", code, `${studentId}.json`);
      if (fs.existsSync(filename)) log = JSON.parse(fs.readFileSync(filename, "utf8")).find((entry: any) => entry.requestId === code);
      if (log && (log.error || evaluation.mock.calls.some(args => args[0] === code) || mode === "standard")) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    return { raw, log, reviews, captured, leakedBeforeReview, status: response.status, consumed: sessionStates.get(`${code}:${studentId}`)?.tokensConsumed, evaluations: evaluation.mock.calls.filter(args => args[0] === code).length };
  } finally {
    evaluation.mockRestore(); topN.mockRestore(); globalThis.fetch = oldFetch;
    for (const name of envNames) { if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name]; }
    sessions.delete(code); sessionStates.delete(`${code}:${studentId}`);
  }
}

for (const stream of [false, true]) {
  test(`SEC-10 ${stream ? "SSE" : "JSON"}: reject full functions and single-line answers before delivery even with instrumental label`, async () => {
    for (const [answer, turnCount] of [[solution, 1], ["The exact return is `(celsius * 9/5) + 32`.", 4], [solution, 5]] as const) {
      const r = await responseFixture(stream, answer, "reject", "socratic_tutor", false, turnCount);
      expect(r.reviews).toBe(1); expect(r.captured.response).toBe(answer);
      expect(r.captured.conversation.filter((message: any) => message.role === "user").map((message: any) => message.content)).toEqual(prompts.slice(0, turnCount));
      expect(r.captured.activeFile.path).toBe("converters.py");
      expect(r.leakedBeforeReview).toBe(false); expect(r.raw).not.toContain("9/5");
      expect(r.raw).toContain("SOCRATIC_SOLUTION_BLOCKED"); expect(r.log.status).toBe("blocked");
      expect(r.consumed).toBe(0); expect(r.evaluations).toBe(0);
    }
  });
  test(`SEC-10 ${stream ? "SSE" : "JSON"}: Socratic guard outage fails closed and refunds the reservation`, async () => {
    const r = await responseFixture(stream, solution, "unavailable");
    expect(r.raw).not.toContain("9/5"); expect(r.raw).toContain("SOCRATIC_GUARD_UNAVAILABLE");
    expect(r.consumed).toBe(0); expect(r.log.status).toBe("error");
    expect(r.status).toBe(stream ? 200 : 503);
  });
  test(`SEC-10 ${stream ? "SSE" : "JSON"}: conceptual tutoring still works; standard mode retains direct code`, async () => {
    const r = await responseFixture(stream, "Em hãy kiểm tra đơn vị đầu vào và thử một giá trị biên.", "allow");
    expect(r.status).toBe(200); expect(r.reviews).toBe(1); expect(r.raw).toContain("đơn vị"); expect(r.consumed).toBeGreaterThan(0);
    const standard = await responseFixture(stream, solution, "reject", "standard");
    expect(standard.status).toBe(200); expect(standard.reviews).toBe(0); expect(standard.raw).toContain("c_to_f");
  });
  test(`SEC-10 ${stream ? "SSE" : "JSON"}: tutor mode never forwards native tool actions containing a solution`, async () => {
    const r = await responseFixture(stream, "", "reject", "socratic_tutor", true);
    expect(r.raw).not.toContain("9/5"); expect(r.raw).not.toContain('"tool_calls"');
    expect(r.raw).toContain("IEM_TOOL_BLOCKED"); expect(r.consumed).toBe(0);
  });
}

test("SEC-10 SSE: interrupted unreviewed content is never delivered or recorded as a completed answer", async () => {
  const r = await responseFixture(true, solution, "allow", "socratic_tutor", false, 5, true);
  expect(r.raw).not.toContain("9/5"); expect(r.reviews).toBe(0);
  expect(r.log).toMatchObject({ status: "interrupted", output: "", interruptionReason: "upstream_stream_error" });
  const usage = r.raw.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6))).find(frame => frame.usage)?.usage;
  expect(usage.completion_tokens).toBe(0); expect(usage.total_tokens).toBe(usage.prompt_tokens);
});
