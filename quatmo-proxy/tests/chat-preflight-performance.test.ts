import { expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";

if (process.env.PROXY_REFACTOR_SANDBOX !== "1") throw new Error("Use scripts/test-isolated.ts");
const { chatRouter } = await import("../src/routes/chat");
const classifier = await import("../src/services/classifier/index");
const { classifierConcurrencyController } = await import("../src/services/classifier/concurrencyLimiter");
const { sessions, sessionStates } = await import("../src/services/sessionStore");
const { getJwtSecret } = await import("../src/services/jwtKey");
const app = new Hono(); app.route("/chat", chatRouter);
let sequence = 0;

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

for (const scenario of ["classification_finishes_first", "guard_finishes_first", "guard_rejects"] as const) {
  test(`PERF-01: parallel preflight preserves both gates (${scenario})`, async () => {
    const code = `PREFLIGHT_${++sequence}`, id = "ST001", now = Math.floor(Date.now() / 1000);
    sessions.set(code, { sessionCode: code, startTime: now, createdAt: Date.now(), durationMinutes: 60, aiOption: "chatbot", aiValidityMinutes: 60, defaultTokenBudget: 100000, allowedStudentIds: new Set([id]), promptMode: "scaffolded_code" });
    sessionStates.set(`${code}:${id}`, { sessionCode: code, studentId: id, loginTimestamp: now, hasLoggedIn: true, reassigned: false, tokensConsumed: 0 });
    const jwt = await sign({ sessionCode: code, studentId: id, loginTime: now, sessionEndTime: now + 3600, exp: now + 3600 }, getJwtSecret(), "HS256");
    const names = ["ALLOWED_MODES", "CLASSIFIER_API_URL", "CUSTOM_BASE_URL"];
    const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
    process.env.ALLOWED_MODES = "AGENT"; process.env.CLASSIFIER_API_URL = "http://perf-guard.test/v1"; process.env.CUSTOM_BASE_URL = "http://perf-main.test/v1";
    const classification = gate(), guard = gate();
    let classificationStarted = false, guardStarted = false, classificationDone = false, guardDone = false, mainCalls = 0;
    const wait = spyOn(classifierConcurrencyController, "waitForClient").mockImplementation(async (_key, timeout) => {
      expect(timeout).toBe(2000); classificationStarted = true;
      await classification.promise; classificationDone = true;
    });
    const latest = spyOn(classifier, "getStudentTopNClassification").mockImplementation(async () => {
      expect(classificationDone).toBe(true);
      return { label: "executive", confidence: 0.95, source: "fresh-window", windowSize: 5 };
    });
    const evaluate = spyOn(classifier, "queueEvaluation").mockResolvedValue(null);
    const oldFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      const body = JSON.parse(init.body);
      if (String(url).includes("perf-guard")) {
        if (body.messages[0].content.includes("student's input")) {
          guardStarted = true; await guard.promise; guardDone = true;
          return Response.json({ choices: [{ message: { content: JSON.stringify(scenario === "guard_rejects" ? { allowed: false, reason: "LANGUAGE_NOT_SUPPORTED", message: "Please use English or Vietnamese." } : { allowed: true }) } }] });
        }
        return Response.json({ choices: [{ message: { content: '{"allowed":true}' } }] });
      }
      mainCalls++;
      expect(classificationDone).toBe(true); expect(guardDone).toBe(true);
      expect(latest).toHaveBeenCalledTimes(1);
      expect(body.messages[0].content).toContain("SCAFFOLDED AI TUTOR POLICY");
      return Response.json({ choices: [{ message: { content: "Think about the input and state your own next step." }, finish_reason: "stop" }] });
    }) as typeof fetch;
    const request = app.request("/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json", "x-client-type": "quatmo-code" }, body: JSON.stringify({ requestId: code, conversationId: code, stream: false, messages: [{ role: "user", content: "Explain a Python loop." }] }) });
    try {
      // Gates stay closed. This tests concurrency, without a flaky latency threshold.
      for (let step = 0; step < 50 && (!classificationStarted || !guardStarted); step++) await new Promise(resolve => setTimeout(resolve, 2));
      expect(classificationStarted).toBe(true); expect(guardStarted).toBe(true); expect(mainCalls).toBe(0);
      if (scenario === "classification_finishes_first") classification.resolve(); else guard.resolve();
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(mainCalls).toBe(0);
      classification.resolve(); guard.resolve();
      const response = await request; await response.text();
      expect(response.status).toBe(scenario === "guard_rejects" ? 400 : 200);
      expect(mainCalls).toBe(scenario === "guard_rejects" ? 0 : 1);
      if (scenario === "guard_rejects") expect(sessionStates.get(`${code}:${id}`)?.tokensConsumed).toBe(0);
      else for (let step = 0; step < 100 && !evaluate.mock.calls.some(args => args[0] === code); step++) await new Promise(resolve => setTimeout(resolve, 2));
    } finally {
      classification.resolve(); guard.resolve(); await request;
      wait.mockRestore(); latest.mockRestore(); evaluate.mockRestore(); globalThis.fetch = oldFetch;
      for (const name of names) { if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name]; }
      sessions.delete(code); sessionStates.delete(`${code}:${id}`);
    }
  });
}
