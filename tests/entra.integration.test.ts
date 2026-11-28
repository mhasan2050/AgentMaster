import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import pg from "pg";

test("Entra sign-in binds tenant, object ID, state, nonce, signature and approved role", { skip: !process.env.TEST_DATABASE_URL, timeout: 30000 }, async () => {
  const root = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const schema = `test_${randomBytes(8).toString("hex")}`;
  await root.query(`CREATE SCHEMA "${schema}"`);
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  const origin = "http://127.0.0.1:33141";
  let server: ChildProcess | undefined;
  let output = "";
  try {
    server = spawn(process.execPath, ["--import", "./tests/mock-entra.mjs", "dist/server.js"], {
      env: { ...process.env, DATABASE_URL: url.toString(), CUSTOMER_NAME: "Test", ADMIN_EMAIL: "admin@example.com",
        ADMIN_PASSWORD: "test-password-long-enough", SESSION_SECRET: "x".repeat(40),
        PUBLIC_ORIGIN: origin, COOKIE_SECURE: "false", TRUST_PROXY: "false", APP_PORT: "33141",
        ENTRA_TENANT_ID: "11111111-1111-1111-1111-111111111111", ENTRA_CLIENT_ID: "22222222-2222-2222-2222-222222222222",
        ENTRA_CLIENT_SECRET: "test-secret", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    server.stdout?.on("data", data => { output += data.toString(); });
    server.stderr?.on("data", data => { output += data.toString(); });
    for (let i = 0; i < 100 && !output.includes("listening"); i++) {
      if (server.exitCode !== null) throw new Error(output);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.match(output, /listening/, output);
    const login = await fetch(`${origin}/api/login`, { method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ email: "admin@example.com", password: "test-password-long-enough" }) });
    const adminCookie = login.headers.get("set-cookie")!.split(";")[0];
    const approvedId = "33333333-3333-3333-3333-333333333333";
    const create = await fetch(`${origin}/api/users/entra`, { method: "POST", headers: { origin, cookie: adminCookie, "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.com", objectId: approvedId, role: "auditor" }) });
    assert.equal(create.status, 201);
    const account = await create.json() as { id: number };
    const impersonation = await fetch(`${origin}/api/login`, { method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.com", password: "test-password-long-enough" }) });
    assert.equal(impersonation.status, 401);
    async function start() {
      const response = await fetch(`${origin}/api/auth/entra/start`, { redirect: "manual" });
      assert.equal(response.status, 302, output);
      const target = new URL(response.headers.get("location")!);
      assert.equal(target.searchParams.get("code_challenge_method"), "S256");
      return { cookie: response.headers.get("set-cookie")!.split(";")[0], state: target.searchParams.get("state")!, nonce: target.searchParams.get("nonce")!, challenge: target.searchParams.get("code_challenge")! };
    }
    async function callback(transaction: Awaited<ReturnType<typeof start>>, claims: object, state = transaction.state) {
      const code = Buffer.from(JSON.stringify({ nonce: transaction.nonce, challenge: transaction.challenge, oid: approvedId, ...claims })).toString("base64url");
      return fetch(`${origin}/api/auth/entra/callback?state=${encodeURIComponent(state)}&code=${code}`, { redirect: "manual", headers: { cookie: transaction.cookie } });
    }
    for (const bad of [{ badNonce: true }, { badAudience: true }, { badTenant: true }, { badSignature: true },
      { oid: "44444444-4444-4444-4444-444444444444" }]) {
      const result = await callback(await start(), bad);
      assert.equal(result.headers.get("location"), "/?auth_error=1", output);
    }
    const wrongState = await start();
    assert.equal((await callback(wrongState, {}, `${wrongState.state}x`)).headers.get("location"), "/?auth_error=1");
    const wrongBrowser = await start();
    assert.equal((await callback({ ...wrongBrowser, cookie: `oidc_browser=${"a".repeat(64)}` }, {})).headers.get("location"), "/?auth_error=1");
    const valid = await start();
    const response = await callback(valid, {});
    assert.equal(response.headers.get("location"), "/", output);
    const ssoCookie = response.headers.getSetCookie().find(c => c.startsWith("session="))!.split(";")[0];
    const session = await fetch(`${origin}/api/session`, { headers: { cookie: ssoCookie } });
    assert.equal((await session.json() as { user: { role: string } }).user.role, "auditor");
    assert.equal((await callback(valid, {})).headers.get("location"), "/?auth_error=1");
    assert.equal((await fetch(`${origin}/api/budget`, { method: "PUT", headers: { cookie: ssoCookie, origin, "content-type": "application/json" }, body: JSON.stringify({ monthlyBudget: 10 }) })).status, 403);
    assert.equal((await fetch(`${origin}/api/users/${account.id}`, { method: "PUT", headers: { cookie: adminCookie, origin, "content-type": "application/json" }, body: JSON.stringify({ role: "auditor", active: false }) })).status, 200);
    assert.equal((await fetch(`${origin}/api/session`, { headers: { cookie: ssoCookie } })).status, 401);
    assert.equal((await callback(await start(), {})).headers.get("location"), "/?auth_error=1");
  } finally {
    if (server && server.exitCode === null) { server.kill("SIGTERM"); await new Promise(resolve => server!.once("exit", resolve)); }
    await root.query(`DROP SCHEMA "${schema}" CASCADE`);
    await root.end();
  }
});
