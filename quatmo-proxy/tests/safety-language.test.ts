import { expect, test } from "bun:test";
import { checkText, validateUserMessages } from "../src/services/safetyGuard";
import { getSystemPromptForIem } from "../src/modules/chat/prompts";

test("tutor prompts no longer force English in any mode or IEM label", async () => {
  for (const mode of ["standard", "scaffolded_code", "socratic_tutor"] as const) {
    for (const label of ["instrumental", "mixed", "executive", "none"] as const) {
      const prompt = await getSystemPromptForIem(label, mode);
      expect(prompt).not.toMatch(/English only|ONLY in English|NEVER use Vietnamese/i);
    }
  }
});

test("input and output guards retain profanity and programming scope rejection", async () => {
  const previousUrl = process.env.CLASSIFIER_API_URL;
  const oldFetch = globalThis.fetch;
  process.env.CLASSIFIER_API_URL = "http://guard-fixture.test/v1";
  try {
    for (const [reason, type] of [["PROFANITY_DETECTED", "profanity"], ["NOT_PYTHON_WEB_RELATED", "not_python"]] as const) {
      globalThis.fetch = (async (_url: any, options: any) => {
        const prompt = JSON.parse(options.body).messages[0].content;
        expect(prompt).toContain("Vietnamese and English are both allowed");
        expect(prompt).toContain("No Profanity");
        expect(prompt).toContain("Programming Stack Scope");
        return Response.json({ choices: [{ message: { content: JSON.stringify({ allowed: false, reason, message: "Fixture refusal" }) } }] });
      }) as typeof fetch;
      for (const result of [
        await validateUserMessages([{ role: "user", content: [{ type: "text", text: "Nội dung kiểm thử bằng tiếng Việt" }] }]),
        await checkText("Nội dung kiểm thử bằng tiếng Việt"),
      ]) {
        expect(result).toMatchObject({ allowed: false, violation: { type, code: reason, message: "Fixture refusal" } });
      }
    }
  } finally {
    globalThis.fetch = oldFetch;
    if (previousUrl === undefined) delete process.env.CLASSIFIER_API_URL;
    else process.env.CLASSIFIER_API_URL = previousUrl;
  }
});
