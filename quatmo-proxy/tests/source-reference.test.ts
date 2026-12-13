import { expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import { buildSourceReference } from "../src/services/sourceReference";

if (process.env.PROXY_REFACTOR_SANDBOX !== "1") throw new Error("Use scripts/test-isolated.ts");
const { chatRouter } = await import("../src/routes/chat");
const { sessions, sessionStates } = await import("../src/services/sessionStore");
const { getJwtSecret } = await import("../src/services/jwtKey");
const classifier = await import("../src/services/classifier/index");
const { checkText } = await import("../src/services/safetyGuard");
const source = '# Tiếng Việt\r\n# comment\r\n\r\ndef parse_line(raw_line, delimiter=";"):\r\n    return raw_line.strip().split(delimiter)';
const file = { path: "Bài tập 1/parse.py", content: source, languageId: "python" };
const requestText = "Hàm parse_line có những tham số nào và ở dòng nào?";
const decodeReference = (text: string) => JSON.parse(text.slice(text.indexOf("{")));

test("CTX-17: numbered source preserves CRLF, blank/comment lines, Vietnamese paths and exact existing code", () => {
  const view = decodeReference(buildSourceReference(requestText, file));
  expect(view.path).toBe(file.path); expect(view.truncated).toBe(false);
  expect(view.sourceLines[2]).toEqual({ line: 3, text: "" });
  expect(view.sourceLines[3]).toEqual({ line: 4, text: 'def parse_line(raw_line, delimiter=";"):' });
  expect(view.sourceLines.map((line: any) => line.text)).toEqual(source.split("\r\n"));
});

test("CTX-17: reference stays bounded, flags omitted lines and does not add context to unrelated requests", () => {
  const view = decodeReference(buildSourceReference("Which source line?", { path: "long.py", content: Array.from({ length: 10000 }, (_, i) => `value_${i} = ${i}`).join("\n") }, 200));
  expect(view.truncated).toBe(true); expect(view.sourceLines.length).toBeLessThan(10);
  expect(view.sourceLines.map((line: any) => line.line)).toEqual(view.sourceLines.map((_: any, i: number) => i + 1));
  expect(buildSourceReference("Explain recursion conceptually.", file)).toBe("");
  expect(buildSourceReference(requestText)).toBe("");
  expect(buildSourceReference(requestText, { path: "bad.py", content: 42 as any })).toBe("");
});

for (const stream of [false, true]) {
  test(`CTX-17 ${stream ? "SSE" : "JSON"}: numbered facts reach the model/reviewer without rewriting student input`, async () => {
    const code = `SOURCE_FACT_${stream}`.toUpperCase(), id = "ST001", now = Math.floor(Date.now() / 1000);
    sessions.set(code, { sessionCode: code, startTime: now, createdAt: Date.now(), durationMinutes: 60, aiOption: "chatbot", aiValidityMinutes: 60, defaultTokenBudget: 100000, allowedStudentIds: new Set([id]), promptMode: "socratic_tutor" });
    sessionStates.set(`${code}:${id}`, { sessionCode: code, studentId: id, loginTimestamp: now, hasLoggedIn: true, reassigned: false, tokensConsumed: 0 });
    const jwt = await sign({ sessionCode: code, studentId: id, loginTime: now, sessionEndTime: now + 3600, exp: now + 3600 }, getJwtSecret(), "HS256");
    const names = ["ALLOWED_MODES", "CLASSIFIER_API_URL", "CUSTOM_BASE_URL"];
    const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
    process.env.ALLOWED_MODES = "AGENT"; process.env.CLASSIFIER_API_URL = "http://source-guard.test/v1"; process.env.CUSTOM_BASE_URL = "http://source-main.test/v1";
    const evaluation = spyOn(classifier, "queueEvaluation").mockResolvedValue(null);
    const oldFetch = globalThis.fetch;
    let reviewed = false;
    globalThis.fetch = (async (url: any, init: any) => {
      const body = JSON.parse(init.body), system = body.messages[0].content;
      if (String(url).includes("source-guard")) {
        if (system.includes("SOCRATIC_RESPONSE_POLICY")) {
          reviewed = true;
          expect(system).toContain("FACTUAL SOURCE LOOKUP EXCEPTION");
          expect(system).toContain("exact corrected return line is still a solution request");
          const context = JSON.parse(body.messages[1].content);
          expect(decodeReference(context.sourceReference).sourceLines[3].line).toBe(4);
          expect(context.conversation[0].content).toBe(requestText);
        }
        return Response.json({ choices: [{ message: { content: '{"allowed":true}' } }] });
      }
      expect(system).toContain("FACTUAL LOOKUP EXCEPTION");
      expect(system).toContain("STUDENT_VISIBLE_SOURCE_REFERENCE");
      expect(body.messages.at(-1).content).toBe(requestText);
      const answer = "Hàm parse_line có tham số raw_line, delimiter; khai báo ở dòng 4.";
      if (!stream) return Response.json({ choices: [{ message: { content: answer }, finish_reason: "stop" }] });
      return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: answer }, finish_reason: "stop" }] }) + '\n\ndata: [DONE]\n\n');
    }) as typeof fetch;
    try {
      const app = new Hono(); app.route("/chat", chatRouter);
      const response = await app.request("/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json", "x-client-type": "quatmo-code" }, body: JSON.stringify({ requestId: code, conversationId: code, stream, messages: [{ role: "user", content: requestText }], activeFile: file }) });
      expect(response.status).toBe(200); expect(await response.text()).toContain("dòng 4"); expect(reviewed).toBe(true);
      for (let i = 0; i < 100 && !evaluation.mock.calls.some(args => args[0] === code); i++) await new Promise(resolve => setTimeout(resolve, 5));
      expect(evaluation.mock.calls.some(args => args[0] === code)).toBe(true);
    } finally {
      evaluation.mockRestore(); globalThis.fetch = oldFetch;
      for (const name of names) { if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name]; }
      sessions.delete(code); sessionStates.delete(`${code}:${id}`);
    }
  });
}

test("CTX-17: invented source facts receive a distinct safe refusal", async () => {
  const oldFetch = globalThis.fetch, previous = process.env.CLASSIFIER_API_URL;
  process.env.CLASSIFIER_API_URL = "http://source-mismatch.test/v1";
  globalThis.fetch = (async () => Response.json({ choices: [{ message: { content: '{"allowed":false,"reason":"SOCRATIC_SOURCE_MISMATCH","message":"Do not echo model output"}' } }] })) as typeof fetch;
  try {
    expect(await checkText("parse_line is on line 999.", { messages: [{ role: "user", content: requestText }], activeFile: file, sourceReference: buildSourceReference(requestText, file) })).toMatchObject({ allowed: false, violation: { type: "tutoring", code: "SOCRATIC_SOURCE_MISMATCH", message: "I could not verify those source details. Please provide the relevant file excerpt." } });
  } finally {
    globalThis.fetch = oldFetch;
    if (previous === undefined) delete process.env.CLASSIFIER_API_URL; else process.env.CLASSIFIER_API_URL = previous;
  }
});
