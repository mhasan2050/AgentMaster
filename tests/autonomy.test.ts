import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import pg from "pg";

type Task = { id: string; agent_id: string; kind: string; title: string; status: string; result: string | null; requested_by_name: string | null; depth: number };
type AutoAgent = { id: string; name: string; enabled: boolean; pausedUntil: string | null; memoryCount: number; autonomousRuns: number };
type Goal = { id: string; status: string; steps: { status: string }[] };
type Trigger = { id: string; watching: boolean; last_error: string | null };
type Autonomy = { agents: AutoAgent[]; tasks: Task[]; goals: Goal[]; triggers: Trigger[] };

test("agents work on their own: schedules, memory, delegation, goals, triggers, follow-through and pausing", { skip: !process.env.TEST_DATABASE_URL, timeout: 120000 }, async () => {
  const database = process.env.TEST_DATABASE_URL!;
  const schema = `test_${randomBytes(8).toString("hex")}`;
  const pool = new pg.Pool({ connectionString: database });
  await pool.query(`CREATE SCHEMA "${schema}"`);
  const url = new URL(database);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  const port = 33157;
  const origin = `http://127.0.0.1:${port}`;
  const scratch = mkdtempSync(path.join(tmpdir(), "agentmaster-autonomy-"));
  const mockLog = path.join(scratch, "outbound.jsonl");
  const outbound = () => existsSync(mockLog) ? readFileSync(mockLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, any>) : [];
  let server: ChildProcess | undefined;
  let output = "";
  try {
    mkdirSync(path.join(scratch, "watched"));
    writeFileSync(path.join(scratch, "watched", "existing.txt"), "Already here before the trigger was created.");
    server = spawn(process.execPath, ["--import", "./tests/mock-provider.mjs", "dist/server.js"], {
      env: { ...process.env, DATABASE_URL: url.toString(), CUSTOMER_NAME: "Test", ADMIN_EMAIL: "admin@example.com",
        ADMIN_PASSWORD: "test-password-long-enough", SESSION_SECRET: "x".repeat(40),
        PUBLIC_ORIGIN: origin, COOKIE_SECURE: "false", TRUST_PROXY: "false", APP_PORT: String(port),
        OPENAI_API_KEY: "test-key", OPENAI_MODEL: "test-model", OPENAI_INPUT_PRICE: "10", OPENAI_OUTPUT_PRICE: "10", ANTHROPIC_API_KEY: "",
        MOCK_LOG: mockLog, FILE_ACCESS_ROOT: scratch, ALLOW_LOCAL_CONNECTORS: "true", AUTONOMY_TICK_MS: "250" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    server.stdout?.on("data", data => { output += data.toString(); });
    server.stderr?.on("data", data => { output += data.toString(); });
    for (let i = 0; i < 100 && !output.includes("listening"); i++) {
      if (server.exitCode !== null) throw new Error(`Server failed to start: ${output}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.match(output, /listening/, output);
    let cookie = "";
    const request = (route: string, method = "GET", data?: object) => fetch(`${origin}/api${route}`, {
      method, headers: { origin, ...(cookie ? { cookie } : {}), ...(data ? { "content-type": "application/json" } : {}) }, ...(data ? { body: JSON.stringify(data) } : {})
    });
    const login = async (email: string, password: string) => {
      const response = await request("/login", "POST", { email, password });
      assert.equal(response.status, 200);
      cookie = response.headers.get("set-cookie")!.split(";")[0];
    };
    const state = async () => (await (await request("/autonomy")).json()) as Autonomy;
    async function until<T>(label: string, check: (data: Autonomy) => T | undefined | false): Promise<T> {
      for (let i = 0; i < 120; i++) {
        const found = check(await state());
        if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      throw new Error(`Timed out waiting for: ${label}\n${JSON.stringify(await state(), null, 1).slice(0, 4000)}\n${output.slice(-2000)}`);
    }
    const settings = (overrides: object) => ({ enabled: true, objective: "", intervalMinutes: 60, provider: "demo", connectionIds: [], confirmDataSharing: false,
      memoryEnabled: true, delegates: [], ...overrides });

    await login("admin@example.com", "test-password-long-enough");
    const adminCookie = cookie;
    assert.equal((await request("/users", "POST", { email: "operator@example.com", password: "operator-password-long", role: "operator" })).status, 201);
    await login("operator@example.com", "operator-password-long");
    assert.equal((await request("/autonomy")).status, 403, "operators cannot see autonomous work");
    cookie = adminCookie;

    const [support, analyst, ops] = await (await request("/agents")).json() as { id: string; name: string }[];
    assert.ok((await state()).agents.every(agent => !agent.enabled), "autonomy is off by default");
    assert.equal((await request(`/agents/${support.id}/autonomy`, "PUT", settings({ intervalMinutes: 1 }))).status, 400);
    assert.equal((await request(`/agents/${support.id}/autonomy`, "PUT", settings({ delegates: [support.id] }))).status, 400, "no self-delegation");

    // --- Simulated (demo) agents: a scheduled check-in saves a note and hands work to a named colleague, who reports back ---
    assert.equal((await request(`/agents/${analyst.id}/autonomy`, "PUT", settings({}))).status, 200);
    assert.equal((await request(`/agents/${support.id}/autonomy`, "PUT", settings({ delegates: [analyst.id],
      objective: `Remember: Acme Ltd prefers email.\nAsk ${analyst.name} for this week's ticket trends.` }))).status, 200);
    const followUp = await until("delegated result reaches the requester", data =>
      data.tasks.find(task => task.agent_id === support.id && task.kind === "followup" && task.status === "done"));
    assert.equal(followUp.depth, 2);
    const tasks = (await state()).tasks;
    assert.ok(tasks.some(task => task.agent_id === support.id && task.kind === "schedule" && task.status === "done"));
    assert.ok(tasks.some(task => task.agent_id === analyst.id && task.kind === "delegation" && task.status === "done" && task.requested_by_name === support.name));
    assert.equal(tasks.filter(task => task.kind === "delegation").length, 1, "a follow-up does not hand the same work over again");
    assert.equal((await request(`/agents/${support.id}/autonomy/run-now`, "POST")).status, 201);
    await until("second check-in", data =>
      data.tasks.filter(task => task.agent_id === support.id && task.kind === "schedule" && task.status === "done").length === 2 || undefined);
    const notes = await (await request(`/agents/${support.id}/memories`)).json() as { content: string; source: string }[];
    assert.deepEqual(notes.map(note => [note.content, note.source]), [["Acme Ltd prefers email.", "agent"]]);
    const dashboard = await (await request("/dashboard")).json() as { recent: { source: string }[]; autonomy: { working: number } };
    assert.ok(dashboard.recent.some(run => run.source === "schedule") && dashboard.recent.some(run => run.source === "delegation"));
    assert.equal(dashboard.autonomy.working, 2);

    // --- Goals: planned, worked through one step at a time, and remembered ---
    assert.equal((await request("/goals", "POST", { agentId: analyst.id, title: "Quarterly supplier review", objective: "Recommend which suppliers to renew." })).status, 201);
    const goal = await until("goal completes", data => data.goals.find(item => item.status === "completed"));
    assert.deepEqual(goal.steps.map(step => step.status), ["done", "done", "done"]);
    assert.ok((await (await request(`/agents/${analyst.id}/memories`)).json() as { source: string }[]).some(note => note.source === "goal"));

    // --- Event trigger: the first check learns what exists; a new file then gives the agent a task ---
    const folder = await (await request("/connections", "POST", { type: "files", name: "Watched folder", values: { path: "watched" }, agentIds: [analyst.id] })).json() as { id: string };
    const created = await request("/triggers", "POST", { agentId: analyst.id, connectionId: folder.id, instructions: "Summarise each new file.", intervalMinutes: 5, confirmDataSharing: false });
    assert.equal(created.status, 201);
    await until("trigger baseline", data => data.triggers.find(item => item.watching));
    writeFileSync(path.join(scratch, "watched", "new-order.txt"), "Order 1042 from Acme Ltd.");
    await pool.query(`UPDATE "${schema}".agent_triggers SET next_check_at=now()`);
    const fired = await until("trigger fires", data => data.tasks.find(task => task.kind === "trigger" && task.status === "done"));
    assert.match(fired.title, /New or changed file on Watched folder/);
    assert.equal((await state()).tasks.filter(task => task.kind === "trigger").length, 1, "existing files do not fire");

    // --- Live model: memory is offered as background in the system prompt, and the agent can save notes itself ---
    assert.equal((await request(`/agents/${ops.id}/memories`, "POST", { content: "Invoices are approved by Finance on Fridays." })).status, 201);
    assert.equal((await request(`/agents/${ops.id}/autonomy`, "PUT", settings({ provider: "openai", objective: 'CALL remember {"note":"Supplier X is on stop."}' }))).status, 200);
    await until("live check-in", data => data.tasks.find(task => task.agent_id === ops.id && task.kind === "schedule" && task.status === "done"));
    const call = outbound().filter(entry => entry.model?.tools.includes("remember")).at(-1)!.model;
    assert.match(call.system, /Invoices are approved by Finance on Fridays/);
    assert.match(call.system, /working on your own/);
    assert.ok((await (await request(`/agents/${ops.id}/memories`)).json() as { content: string }[]).some(note => note.content === "Supplier X is on stop."));

    // --- Live delegation via the built-in ability, with the result coming back as a follow-up ---
    assert.equal((await request(`/agents/${ops.id}/autonomy`, "PUT", settings({ provider: "openai", delegates: [analyst.id],
      objective: `CALL delegate_to_agent {"agent_id":"${analyst.id}","task":"List overdue invoices"}` }))).status, 200);
    await until("live delegation round trip", data => data.tasks.find(task => task.agent_id === ops.id && task.kind === "followup" && task.status === "done"));
    assert.ok((await state()).tasks.some(task => task.agent_id === analyst.id && task.title === `From ${ops.name}: List overdue invoices` && task.status === "done"));

    // --- Follow-through: after the manager approves, the agent gets the outcome as a new task ---
    const mail = await (await request("/connections", "POST", { type: "microsoft365", name: "Support inbox", agentIds: [ops.id], values: {
      tenantId: "11111111-1111-1111-1111-111111111111", clientId: "22222222-2222-2222-2222-222222222222", clientSecret: "test-client-secret",
      mailboxId: "33333333-3333-3333-3333-333333333333", allowSend: true } })).json() as { id: string };
    const send = 'CALL c1_send_email {"to":["customer@example.com"],"subject":"Order update","body":"Your order has shipped."}';
    assert.equal((await request(`/agents/${ops.id}/autonomy`, "PUT", settings({ provider: "openai", objective: send, connectionIds: [mail.id] }))).status, 400, "consent is required");
    assert.equal((await request(`/agents/${ops.id}/autonomy`, "PUT", settings({ provider: "openai", objective: send, connectionIds: [mail.id], confirmDataSharing: true }))).status, 200);
    let approvalId = "";
    for (let i = 0; i < 100 && !approvalId; i++) {
      approvalId = ((await (await request("/approvals")).json()) as { id: string; status: string }[]).find(item => item.status === "pending")?.id ?? "";
      if (!approvalId) await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.ok(approvalId, "the autonomous run queued the email for approval");
    assert.equal(outbound().filter(entry => entry.sendMail).length, 0, "nothing is sent before approval");
    assert.equal((await request(`/approvals/${approvalId}/approve`, "POST")).status, 200);
    const after = await until("follow-up after approval", data => data.tasks.find(task => task.agent_id === ops.id && task.kind === "followup" && task.title === "Follow up: send_email executed" && task.status === "done"));
    assert.ok(after);
    assert.equal(outbound().filter(entry => entry.sendMail).length, 1);
    assert.equal((await request(`/agents/${ops.id}/autonomy`, "PUT", settings({ enabled: false }))).status, 200);
    assert.ok((await state()).tasks.filter(task => task.agent_id === ops.id).every(task => task.status !== "queued"), "switching off cancels queued work");

    // --- A blocked or failed task pauses the agent until an administrator resumes it ---
    const broke = await (await request("/agents", "POST", { name: "Unfunded", description: "No budget", role: "Test agent", monthlyBudget: 0 })).json() as { id: string };
    assert.equal((await request(`/agents/${broke.id}/autonomy`, "PUT", settings({ provider: "openai", objective: "Check the ledger" }))).status, 200);
    const paused = await until("agent pauses", data => data.agents.find(agent => agent.id === broke.id && agent.pausedUntil));
    assert.ok(new Date(paused.pausedUntil!) > new Date());
    assert.match((await state()).tasks.find(task => task.agent_id === broke.id)!.result ?? "", /budget/);
    assert.equal((await request(`/agents/${broke.id}/autonomy/resume`, "POST")).status, 200);
    assert.equal((await state()).agents.find(agent => agent.id === broke.id)!.pausedUntil, null);
    assert.equal((await request(`/agents/${broke.id}/autonomy`, "PUT", settings({ enabled: false }))).status, 200);
    assert.equal(output.includes("Autonomy tick failed"), false, output);
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill("SIGTERM");
      await new Promise(resolve => server!.once("exit", resolve));
    }
    rmSync(scratch, { recursive: true, force: true });
    await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await pool.end();
  }
});
