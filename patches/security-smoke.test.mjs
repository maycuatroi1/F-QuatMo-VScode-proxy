// Smoke test cho patch 02 + client gate. CHI chay tren moi truong staging (script tao lecturer/student/session gia).
// Cach chay: B=http://staging:3000 PROXY_API_KEY=... ADMIN_PASSWORD=... bun security-smoke.test.mjs
// Server can chay voi: CLIENT_GATE_MODE=enforce CLIENT_REQUIRE_LATEST=true RATE_LIMIT_AGENT_PER_MINUTE=3
const B = process.env.B || "http://127.0.0.1:3999";
const MK = process.env.PROXY_API_KEY;
let pass = 0, fail = 0;
const ok = (cond, name, extra="") => { if (cond) { pass++; console.log("PASS", name); } else { fail++; console.log("FAIL", name, extra); } };
const j = async (method, path, { token, body, headers = {} } = {}) => {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined && !(body instanceof FormData)) h["content-type"] = "application/json";
  const r = await fetch(B + path, { method, headers: h, body: body === undefined ? undefined : (body instanceof FormData ? body : JSON.stringify(body)) });
  let data; const t = await r.text(); try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data, headers: r.headers };
};
const CH = { "X-Client-Version": process.env.TEST_CLIENT_VERSION || "1.95.2", "X-Client-Commit": "0c305f1b8afea035cdb283bef94edb88b7029f98", "X-Client-Extension-Version": "1.2.1" };

// C2 admin bypass
ok((await j("GET", "/admin/lecturers?x=/login")).status === 401, "C2 query-string /login bypass blocked");
ok((await j("GET", "/admin/lecturers/login")).status === 401, "C2 path-contains-login bypass blocked");
ok((await j("GET", "/v1/admin/lecturers?/login")).status === 401, "C2 /v1 bypass blocked");
const adm = await j("POST", "/admin/login", { body: { username: "admin", password: process.env.ADMIN_PASSWORD } });
ok(adm.status === 200 && adm.data.token, "admin login still works");
const AT = adm.data.token;
ok((await j("GET", "/admin/lecturers", { token: AT })).status === 200, "admin JWT works");
ok((await j("GET", "/admin/lecturers", { token: MK })).status === 200, "master key works");
ok((await j("GET", "/admin/release/current")).status === 401, "/admin/release/current needs auth");

// lecturers
for (const u of ["lec1", "lec2"]) await j("POST", "/admin/lecturers", { token: AT, body: { username: u, password: "Lecturer-Pass-123", name: u } });
const L1 = (await j("POST", "/admin/login", { body: { username: "lec1", password: "Lecturer-Pass-123" } })).data.token;
const L2 = (await j("POST", "/admin/login", { body: { username: "lec2", password: "Lecturer-Pass-123" } })).data.token;
ok(L1 && L2, "lecturer login works");
const s1 = await j("POST", "/admin/sessions", { token: L1, body: { durationMinutes: 60, aiOption: "agent", aiValidityMinutes: 60, defaultTokenBudget: 100000 } });
const S1 = s1.data.sessionCode; ok(!!S1, "lecturer creates session");
ok((await j("PATCH", `/admin/sessions/${S1}`, { token: L2, body: { defaultTokenBudget: 1 } })).status === 403, "H1 other lecturer cannot PATCH session");
ok((await j("PATCH", `/admin/sessions/${S1}`, { token: L1, body: { defaultTokenBudget: 100000 } })).status === 200, "owner can PATCH session");
ok((await j("PATCH", `/admin/sessions/${S1}`, { token: AT, body: { defaultTokenBudget: 100000 } })).status === 200, "admin can PATCH any session");
ok((await j("GET", `/admin/sessions/${S1}/logs`, { token: L2 })).status === 403, "H1 other lecturer cannot download session logs");
ok((await j("GET", `/admin/visualize/sessions/${S1}/accounts`, { token: L2 })).status === 403, "H1 other lecturer cannot visualize accounts");
ok((await j("GET", `/admin/visualize/sessions/${S1}/accounts`, { token: L1 })).status === 200, "owner can visualize accounts");
ok((await j("GET", "/admin/logs/download-all", { token: L1 })).status === 403, "H1 lecturer cannot download all logs");
ok([200,404].includes((await j("GET", "/admin/logs/download-all", { token: AT })).status), "admin can download all logs");
ok((await j("GET", "/admin/visualize/guests", { token: L1 })).status === 403, "H1 lecturer cannot read guest logs");
ok((await j("GET", "/admin/sessions", { token: L1 })).status === 200, "lecturer list own sessions still works");

// C1 release publication
ok((await j("POST", "/release/set-latest", { body: { version: "9.9.9", commit: "x", downloadUrl: "https://evil.com/a.exe" } })).status === 401, "C1 unauth set-latest blocked");
ok((await j("POST", "/v1/release/set-latest", { body: { version: "9.9.9", commit: "x" } })).status === 401, "C1 unauth /v1 set-latest blocked");
ok((await j("POST", "/release/set-latest", { token: L1, body: { version: "9.9.9", commit: "x" } })).status === 401, "C1 lecturer cannot publish");
ok((await j("POST", "/release/set-latest", { token: AT, body: { version: "9.9.9", commit: "x", downloadUrl: "javascript:alert(1)" } })).status === 400, "C1 javascript: url rejected");
ok((await j("POST", "/release/set-latest", { token: AT, body: { version: "9.9.9", commit: "x", downloadUrl: "https://evil.com/a.exe" } })).status === 400, "C1 foreign host rejected");
ok((await j("POST", "/release/sync-s3")).status === 200, "sync-s3 still public (throttled)");
ok((await j("GET", "/release/current")).status === 200, "release/current still public");

// students + session login
await j("POST", "/admin/students", { token: L1, body: { students: [{ studentId: "HE100001", password: "pw-a1-xyz" }, { studentId: "HE100002", password: "pw-b1-xyz" }] } });
await j("POST", `/admin/sessions/${S1}/students`, { token: L1, body: { studentIds: ["HE100001", "HE100002"] } });
const la = await j("POST", "/session/login", { headers: CH, body: { sessionCode: S1, studentId: "HE100001", password: "pw-a1-xyz" } });
ok(la.status === 200 && la.data.token, "student session login (new client)", JSON.stringify(la.data));
const TA = la.data.token;
const payload = JSON.parse(Buffer.from(TA.split(".")[1], "base64url").toString());
ok(payload.cgv === 1, "session token carries cgv claim");
const lb = await j("POST", "/session/login", { headers: CH, body: { sessionCode: S1, studentId: "HE100002", password: "pw-b1-xyz" } });
const TB = lb.data.token;

// C5 upload IDOR
const fd = (sid, rel = "exam_records/r1/events.jsonl") => { const f = new FormData(); f.append("sessionCode", S1); f.append("studentId", sid); f.append("files", new Blob(["{}"]), "x"); f.append("filePaths", JSON.stringify([rel])); return f; };
ok((await j("POST", "/session/upload-logs", { token: TA, body: fd("HE100002") })).status === 403, "C5 cannot upload into another student");
ok((await j("POST", "/session/upload-logs", { token: TA, body: fd("HE100001") })).status === 200, "own upload works");
ok((await j("POST", "/session/upload-logs", { token: TA, body: fd("HE100001", "../../../x.txt") })).status === 400, "C5 path traversal rejected");
ok((await j("POST", "/session/upload-logs", { token: TA, body: fd("HE100001", "/etc/passwd") })).status === 400, "C5 absolute path rejected");
const mixed = new FormData(); mixed.append("files", new Blob(["{}"]), "a"); mixed.append("files", new Blob(["x"]), "b"); mixed.append("filePaths", JSON.stringify(["exam_records/ok.json", "../escape.txt"]));
ok((await j("POST", "/session/upload-logs", { token: TA, body: mixed })).status === 200, "C5 mixed upload keeps valid files, drops unsafe ones");
const legacy = await j("POST", "/session/upload-logs", { token: TB, body: { files: [{ relativePath: "exam_records/r/metadata.json", content: "{}" }] } });
ok(legacy.status === 200 && legacy.data.studentId === "HE100002", "legacy JSON upload (ids from token) works");
const userTok = (await j("POST", "/auth/login", { body: { studentId: "HE100001", password: "pw-a1-xyz" } })).data.token;
ok(!!userTok, "global user login works");
ok((await j("POST", "/session/upload-logs", { token: userTok, body: fd("HE100002") })).status === 403, "C5 user token cannot upload");

// account enumeration
const e1 = await j("POST", "/auth/login", { body: { studentId: "NOPE999", password: "x" } });
ok(e1.data.error === "Incorrect student ID or password.", "no account enumeration message");

// Gate
const chatOld = await j("POST", "/v1/chat/completions", { token: userTok, headers: { "x-client-type": "quatmo-chat" }, body: { messages: [{ role: "user", content: "hi" }] } });
ok(chatOld.status === 426, "gate blocks old client (user token, no headers)", chatOld.status);
const chatNew = await j("POST", "/v1/chat/completions", { token: userTok, headers: { ...CH, "x-client-type": "quatmo-chat" }, body: { messages: [{ role: "user", content: "hi" }] } });
ok(chatNew.status !== 426, "gate lets new client through", chatNew.status);
const chatSess = await j("POST", "/v1/chat/completions", { token: TA, headers: { "x-client-type": "quatmo-chat" }, body: { messages: [{ role: "user", content: "hi" }] } });
ok(chatSess.status !== 426, "verified session token exempt from re-check", chatSess.status);
const oldLogin = await j("POST", "/session/login", { body: { sessionCode: S1, studentId: "HE100001", password: "pw-a1-xyz" } });
ok(oldLogin.status === 426 && typeof oldLogin.data.error === "string", "old client session login gets readable 426");
const hs = await j("GET", "/v1/client/handshake", { headers: { "X-Client-Version": "1.0.0" } });
ok(hs.status === 200 && hs.data.status === "outdated", "handshake reports outdated");

// H2 rate limit bypass
let codes = [];
for (let i = 0; i < 5; i++) codes.push((await j("POST", "/v1/chat/completions", { token: userTok, headers: { ...CH, "x-client-type": "quatmo-code" }, body: { messages: [{ role: "user", content: "hi" }] } })).status);
ok(codes.includes(429), "H2 agent header no longer bypasses rate limit", codes.join(","));
// Session tokens share keyId "session-<code>": one student must not throttle classmates.
for (let i = 0; i < 5; i++) await j("POST", "/v1/chat/completions", { token: TA, headers: { ...CH, "x-client-type": "quatmo-code" }, body: { messages: [{ role: "user", content: "hi" }] } });
const other = await j("POST", "/v1/chat/completions", { token: TB, headers: { ...CH, "x-client-type": "quatmo-code" }, body: { messages: [{ role: "user", content: "hi" }] } });
ok(other.status !== 429, "rate limit is per student, not per session", other.status);

// Native updater must only be offered installers
const nu = await j("GET", "/v1/api/update/win32-x64-user/stable/0000000000000000000000000000000000000000");
ok(nu.status === 204 || (nu.status === 200 && /\.exe(\?|$)/i.test(String(nu.data.url || ""))), "native updater only offered an installer", `${nu.status} ${JSON.stringify(nu.data).slice(0, 120)}`);

// CORS
const evil = await fetch(B + "/health", { headers: { Origin: "https://evil.com" } });
ok(!evil.headers.get("access-control-allow-origin"), "H4 CORS rejects foreign origin");
const good = await fetch(B + "/health", { headers: { Origin: "https://admin.iahn.hanoi.vn" } });
ok(good.headers.get("access-control-allow-origin") === "https://admin.iahn.hanoi.vn", "CORS allows own domain");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
