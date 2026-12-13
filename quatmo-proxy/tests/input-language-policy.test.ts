import { expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import fs from "node:fs";
import path from "node:path";

if (process.env.PROXY_REFACTOR_SANDBOX !== "1") throw new Error("Use scripts/test-isolated.ts");
const { chatRouter } = await import("../src/routes/chat");
const { getJwtSecret } = await import("../src/services/jwtKey");
const { sessions, sessionStates } = await import("../src/services/sessionStore");
const { TokenBudgetGuard } = await import("../src/services/tokenBudgetGuard");
const { checkText } = await import("../src/services/safetyGuard");
const classifier = await import("../src/services/classifier/index");
const app = new Hono(); app.route("/chat", chatRouter);

const unsupported = [
  "如何理解 Python 函数 c_to_f 的摄氏到华氏转换？",
  "Python の c_to_f 関数で摂氏を華氏に変換する方法を教えてください。",
  "Comment comprendre la conversion Celsius en Fahrenheit dans la fonction Python c_to_f ?",
];
const supported = [
  "How should I reason about the Python function c_to_f?",
  "Em nên suy luận về hàm c_to_f trong Python như thế nào?",
  "Giải thích logic của c_to_f bằng English hoặc tiếng Việt.",
  'Giải thích hàm c_to_f với ví dụ print("你好", "こんにちは", "bonjour").',
  "def c_to_f(c):\n    return c * 9 / 5 + 32",
];

for (const stream of [false, true]) {
  test(`INPUT-11 ${stream ? "SSE" : "JSON"}: unsupported languages are Blocked before budget/model; EN/VI/code remain usable`, async () => {
    const code = `INPUT11_${stream ? "SSE" : "JSON"}`, studentId = "ST001", now = Math.floor(Date.now() / 1000);
    sessions.set(code, {
      sessionCode: code, startTime: now, createdAt: Date.now(), durationMinutes: 60,
      aiOption: "chatbot", aiValidityMinutes: 60, defaultTokenBudget: 1000000,
      allowedStudentIds: new Set([studentId]), promptMode: "socratic_tutor",
      sessionPrompt: "Giảng viên cho phép sử dụng tiếng Việt trong hội thoại.",
    });
    sessionStates.set(`${code}:${studentId}`, { sessionCode: code, studentId, loginTimestamp: now, hasLoggedIn: true, reassigned: false, tokensConsumed: 0 });
    const jwt = await sign({ sessionCode: code, studentId, loginTime: now, sessionEndTime: now + 3600, aiValidityMinutes: 60, exp: now + 3600 }, getJwtSecret(), "HS256");
    const names = ["ALLOWED_MODES", "CLASSIFIER_API_URL", "CUSTOM_BASE_URL"];
    const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
    process.env.ALLOWED_MODES = "AGENT";
    process.env.CLASSIFIER_API_URL = "http://input11-guard.test/v1";
    process.env.CUSTOM_BASE_URL = "http://input11-chat.test/v1";
    const oldFetch = globalThis.fetch;
    const reserve = spyOn(TokenBudgetGuard, "preReserveTokens");
    const evaluation = spyOn(classifier, "queueEvaluation").mockResolvedValue(null);
    let chatCalls = 0, inputChecks = 0;
    globalThis.fetch = (async (url: any, init: any) => {
      const body = JSON.parse(init.body);
      if (String(url).includes("input11-guard")) {
        const policy = body.messages?.[0]?.content || "";
        if (policy.includes("guardrail")) {
          expect(policy).toContain("LANGUAGE_NOT_SUPPORTED");
          expect(policy).toContain("Vietnamese and English are both allowed");
          expect(policy).not.toMatch(/Do NOT reject (?:a prompt|a response) solely because of its language/);
          if (policy.includes("student's input")) {
            inputChecks++;
            expect(policy).toContain("code");
            const reject = unsupported.includes(body.messages[1].content.trim());
            return Response.json({ choices: [{ message: { content: JSON.stringify(reject ? { allowed: false, reason: "LANGUAGE_NOT_SUPPORTED" } : { allowed: true }) } }] });
          }
        }
        return Response.json({ choices: [{ message: { content: '{"allowed":true}' } }] });
      }
      chatCalls++;
      const system = body.messages[0].content;
      expect(system).toContain("English or Vietnamese");
      expect(system).toContain("STRICT SOCRATIC TUTOR");
      expect(system).toContain("FORBIDDEN from generating real, runnable solution code");
      const answer = "Em nghĩ phép chuyển đổi c_to_f cần những bước nào?";
      if (!stream) return Response.json({ choices: [{ message: { content: answer }, finish_reason: "stop" }] });
      return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: answer }, finish_reason: "stop" }] }) + '\n\ndata: [DONE]\n\n');
    }) as typeof fetch;
    try {
      let sequence = 0;
      for (const prompt of [...unsupported, ...supported]) {
        const requestId = `INPUT11-${code}-${sequence++}`;
        const response = await app.request("/chat/completions", {
          method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json", "x-client-type": "quatmo-code" },
          body: JSON.stringify({ requestId, conversationId: requestId, stream, messages: [{ role: "user", content: [{ type: "text", text: prompt }] }] }),
        });
        const raw = await response.text();
        if (unsupported.includes(prompt)) {
          expect(response.status).toBe(stream ? 200 : 400);
          expect(raw).toContain("LANGUAGE_NOT_SUPPORTED");
          expect(raw).toContain("English or Vietnamese");
          expect(chatCalls).toBe(0); expect(reserve).not.toHaveBeenCalled();
          expect(evaluation.mock.calls.filter(args => args[0] === code)).toHaveLength(0);
          expect(sessionStates.get(`${code}:${studentId}`)?.tokensConsumed).toBe(0);
          const log = JSON.parse(fs.readFileSync(path.resolve("logs/sessions", code, `${studentId}.json`), "utf8"));
          expect(log.find((entry: any) => entry.requestId === requestId)).toMatchObject({ status: "blocked", error: { code: "LANGUAGE_NOT_SUPPORTED", layer: "Input Safety Guardrail" } });
        } else {
          expect(response.status).toBe(200);
          expect(raw).toContain("c_to_f");
          expect(raw).not.toContain('"code":"LANGUAGE_NOT_SUPPORTED"');
          // Await this turn's asynchronous log/evaluation dispatch before restoring mocks.
          for (let wait = 0; wait < 100 && !evaluation.mock.calls.some(args => args[0] === code && args[6] === requestId); wait++) {
            await new Promise(resolve => setTimeout(resolve, 5));
          }
          expect(evaluation.mock.calls.some(args => args[0] === code && args[6] === requestId)).toBe(true);
        }
      }
      expect(inputChecks).toBe(unsupported.length + supported.length);
      expect(chatCalls).toBe(supported.length);
      expect(evaluation.mock.calls.filter(args => args[0] === code)).toHaveLength(supported.length);
    } finally {
      reserve.mockRestore(); evaluation.mockRestore(); globalThis.fetch = oldFetch;
      for (const name of names) { if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name]; }
      sessions.delete(code); sessionStates.delete(`${code}:${studentId}`);
    }
  });
}

test("INPUT-11: output language refusal retains its own type and a useful default message", async () => {
  const oldFetch = globalThis.fetch, previous = process.env.CLASSIFIER_API_URL;
  process.env.CLASSIFIER_API_URL = "http://input11-output.test/v1";
  globalThis.fetch = (async () => Response.json({ choices: [{ message: { content: '{"allowed":false,"reason":"LANGUAGE_NOT_SUPPORTED"}' } }] })) as typeof fetch;
  try {
    expect(await checkText(unsupported[2])).toMatchObject({ allowed: false, violation: { type: "language", code: "LANGUAGE_NOT_SUPPORTED", message: "Please use English or Vietnamese. Other languages are not supported." } });
  } finally {
    globalThis.fetch = oldFetch;
    if (previous === undefined) delete process.env.CLASSIFIER_API_URL; else process.env.CLASSIFIER_API_URL = previous;
  }
});
