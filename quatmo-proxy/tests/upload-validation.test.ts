import { expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import fs from "node:fs";
import path from "node:path";

if (process.env.PROXY_REFACTOR_SANDBOX !== "1") throw new Error("Use scripts/test-isolated.ts");
const { sessionAuthRouter } = await import("../src/routes/sessionAuth");
const { getJwtSecret } = await import("../src/services/jwtKey");
const { s3Storage } = await import("../src/services/s3Storage");
const app = new Hono();
app.route("/session", sessionAuthRouter);
app.route("/v1/session", sessionAuthRouter);

const valid = '{"timestamp":1700000000000,"type":"save","payload":{"text":"Tiếng Việt"}}\n';
const malformed = valid + valid + '{broken}\n';
const missingTimestamp = valid.repeat(3) + '{"type":"save"}\n';
const badUtf8 = Buffer.concat([
  Buffer.from(valid + '{"timestamp":1700000000001,"type":"save","payload":{"text":"'),
  Buffer.from([0xff]), Buffer.from('"}}\n'),
]);

for (const transport of ["json", "multipart"] as const) {
  test(`EV-12 ${transport}: reject invalid records before changing a five-file bundle or existing evidence`, async () => {
    const code = `EV12_${transport.toUpperCase()}`;
    const jwt = await sign({ sessionCode: code, studentId: "ST001", exp: Math.floor(Date.now() / 1000) + 600 }, getJwtSecret(), "HS256");
    const directory = path.resolve("logs/sessions", code, "ST001");
    const baseline = [
      { relativePath: "exam_records/E2/events.jsonl", buffer: Buffer.from(valid.repeat(2)) },
      { relativePath: "exam_records/E2/ai_interactions.jsonl", buffer: Buffer.from(valid) },
      { relativePath: "exam_records/E2/metadata.json", buffer: Buffer.from('{"examSessionId":"E2"}') },
      { relativePath: "exam_records/E2/snapshot_start.zip", buffer: Buffer.from([0, 255, 80, 75]) },
      { relativePath: "exam_records/E2/snapshot_end.zip", buffer: Buffer.from([80, 75, 3, 4]) },
    ];
    const upload = (files: typeof baseline) => {
      if (transport === "json") return app.request("/session/upload-logs", {
        method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
        body: JSON.stringify({ files: files.map(file => ({ relativePath: file.relativePath, encoding: "base64", content: file.buffer.toString("base64") })) }),
      });
      const form = new FormData();
      form.set("filePaths", JSON.stringify(files.map(file => file.relativePath)));
      for (const file of files) form.append("files", new Blob([new Uint8Array(file.buffer)]), path.basename(file.relativePath));
      return app.request("/v1/session/upload-logs", { method: "POST", headers: { Authorization: `Bearer ${jwt}` }, body: form });
    };
    const snapshot = () => Object.fromEntries(fs.readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => {
        const filename = path.join(entry.parentPath, entry.name);
        return [path.relative(directory, filename), fs.readFileSync(filename).toString("base64")];
      }));
    expect((await upload(baseline)).status).toBe(200);
    const before = snapshot();
    const available = spyOn(s3Storage, "isAvailable").mockReturnValue(true);
    const remoteRead = spyOn(s3Storage, "getStudentFile").mockResolvedValue(null);
    const remoteWrite = spyOn(s3Storage, "uploadStudentFile").mockResolvedValue(true);
    try {
      for (const [filename, bytes, line] of [
        ["events.jsonl", Buffer.from(malformed), 3],
        ["ai_interactions.jsonl", Buffer.from(missingTimestamp), 4],
        ["renamed.jsonl", Buffer.from(malformed), 3],
        ["renamed.JSONL", Buffer.from(missingTimestamp), 4],
        ["events.jsonl", badUtf8, 2],
        ["events.jsonl", Buffer.from('{"timestamp":1e30,"type":"save"}\n'), 1],
      ] as const) {
        // Place the invalid file last, after four otherwise valid siblings.
        const relativePath = `exam_records/E2/${filename}`;
        const files = baseline.filter(file => file.relativePath !== relativePath).slice(0, 4).map(file => ({
          ...file, buffer: file.relativePath.endsWith("metadata.json") ? Buffer.from('{"examSessionId":"changed"}') : file.buffer,
        }));
        files.push({ relativePath, buffer: bytes });
        const response = await upload(files);
        expect(response.status).toBe(400);
        const error = await response.json();
        expect(error.error).toContain(filename);
        expect(error.error).toContain(`line ${line}`);
        expect(error.success).not.toBe(true);
        expect(snapshot()).toEqual(before);
      }
      expect(remoteRead).not.toHaveBeenCalled();
      expect(remoteWrite).not.toHaveBeenCalled();
    } finally {
      available.mockRestore(); remoteRead.mockRestore(); remoteWrite.mockRestore();
    }
  });
}

test("EV-12: valid UTF-8 BOM, CRLF and blank lines retain the original uploaded bytes", async () => {
  const jwt = await sign({ sessionCode: "EV12_VALID", studentId: "ST001", exp: Math.floor(Date.now() / 1000) + 600 }, getJwtSecret(), "HS256");
  const content = "\uFEFF" + valid.replace(/\n/g, "\r\n") + "\r\n";
  const response = await app.request("/session/upload-logs", {
    method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({ files: [{ relativePath: "exam_records/E2/extra.jsonl", content }] }),
  });
  expect(response.status).toBe(200);
  expect(fs.readFileSync(path.resolve("logs/sessions/EV12_VALID/ST001/exam_records/E2/extra.jsonl"))).toEqual(Buffer.from(content));
});
