import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { test } from "node:test";
import { ConnectorError, type Live } from "../server/connectors/common.js";
import { discoverTools, mcp, toolModes } from "../server/connectors/mcp.js";

test("MCP connector discovers, pins and calls tools on a real Streamable HTTP server", { timeout: 30000 }, async () => {
  const port = 33211;
  const previous = process.env.ALLOW_LOCAL_CONNECTORS;
  let server: ChildProcess | undefined;
  let output = "";
  try {
    server = spawn(process.execPath, ["tests/mock-mcp.mjs", String(port)], { stdio: ["pipe", "pipe", "pipe"] });
    server.stdout?.on("data", data => { output += data.toString(); });
    server.stderr?.on("data", data => { output += data.toString(); });
    for (let i = 0; i < 100 && !output.includes("listening"); i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.match(output, /listening/, output);
    const url = `http://127.0.0.1:${port}/mcp`;

    // Plain HTTP and loopback targets are refused unless the deployment explicitly allows local connectors.
    delete process.env.ALLOW_LOCAL_CONNECTORS;
    await assert.rejects(async () => mcp.validate({ url }), /must use HTTPS/);
    await assert.rejects(async () => mcp.validate({ url: "https://169.254.169.254/mcp" }), /not allowed/);
    await assert.rejects(async () => mcp.validate({ url: "https://user:pass@example.com/mcp" }), /credentials/);
    process.env.ALLOW_LOCAL_CONNECTORS = "true";
    await assert.rejects(async () => mcp.validate({ url, authHeader: "Cookie", authValue: "x" }), /cannot be used/);
    await assert.rejects(async () => mcp.validate({ url, authValue: "Bearer a\r\nx-evil: 1" }), /invalid/);

    const live: Live = await mcp.validate({ url, authValue: "Bearer mcp-test-token", category: "crm" });
    assert.equal(live.config.category, "crm");
    assert.deepEqual(mcp.tools(live.config), [], "no tool is usable before an administrator enables it");
    assert.match(await mcp.test(live), /Connected to mock-crm\. It offers 3 tool\(s\)/);

    const wrong = await mcp.validate({ url, authValue: "Bearer wrong" });
    await assert.rejects(discoverTools(wrong), (error: unknown) => error instanceof ConnectorError && /rejected the credentials/.test(error.message) && !error.message.includes("wrong"));
    // A server that redirects to another origin must not be followed, so the credential cannot be forwarded.
    await assert.rejects(discoverTools(await mcp.validate({ url: `http://127.0.0.1:${port}/elsewhere`, authValue: "Bearer mcp-test-token" })), ConnectorError);

    const found = await discoverTools(live);
    assert.deepEqual(found.tools.map(tool => [tool.name, tool.readOnly]), [["lookup_customer", true], ["create_invoice", false], ["broken", false]]);
    live.config.discovered = found.tools;
    assert.throws(() => toolModes(live.config, { delete_everything: "auto" }), ConnectorError);
    assert.throws(() => toolModes(live.config, { lookup_customer: "always" }), ConnectorError);
    live.config.tools = toolModes(live.config, { lookup_customer: "auto", create_invoice: "approval", broken: "auto" });
    const tools = mcp.tools(live.config);
    assert.deepEqual(tools.map(tool => [tool.name, tool.approval]), [["lookup_customer", false], ["create_invoice", true], ["broken", false]]);

    const lookup = tools[0];
    assert.match(await lookup.run(live, lookup.prepare({ name: "Acme" })), /Customer Acme: balance 42/);
    const invoice = tools[1];
    assert.match(await invoice.run(live, invoice.prepare({ customer: "Acme", amount: 10 })), /Invoice INV-1 for Acme: 10/);
    // Arguments the server's schema rejects, and tool-reported errors, surface as safe connector errors.
    await assert.rejects(lookup.run(live, lookup.prepare({ name: 5 })), ConnectorError);
    await assert.rejects(tools[2].run(live, {}), /upstream unavailable/);
    assert.throws(() => lookup.prepare({ name: "x".repeat(20000) }), /too large/);

    // Re-validating against the same server keeps the reviewed tools; a different URL discards them.
    const kept = await mcp.validate({ url }, live);
    assert.equal(kept.secrets.authValue, "Bearer mcp-test-token");
    assert.equal(mcp.tools(kept.config).length, 3);
    const moved = await mcp.validate({ url: `http://127.0.0.1:${port}/other` }, live);
    assert.deepEqual(mcp.tools(moved.config), []);
  } finally {
    if (previous === undefined) delete process.env.ALLOW_LOCAL_CONNECTORS; else process.env.ALLOW_LOCAL_CONNECTORS = previous;
    if (server && server.exitCode === null) { server.kill("SIGTERM"); await new Promise(resolve => server!.once("exit", resolve)); }
  }
});
