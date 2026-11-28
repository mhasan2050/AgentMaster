import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

test("trial configuration is unique, private, validated, and not overwritten", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "agentmaster-trial-"));
  const first = path.join(dir, "first.env");
  const second = path.join(dir, "second.env");
  const command = (file: string, slug: string, origin = "https://demo.example.com") => spawnSync(process.execPath, ["scripts/create-trial.mjs",
    "--slug", slug, "--customer", "O'Brien $ Test", "--email", "admin@example.com", "--origin", origin,
    "--port", "3200", "--output", file], { encoding: "utf8" });
  try {
    const result = command(first, "one");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /agentmaster-one/);
    const contents = await readFile(first, "utf8");
    assert.match(contents, /CUSTOMER_NAME='O\\'Brien \$ Test'/);
    assert.equal((await stat(first)).mode & 0o777, 0o600);
    assert.equal(command(first, "one").status, 1);
    assert.equal(await readFile(first, "utf8"), contents);
    assert.equal(command(second, "two").status, 0);
    assert.notEqual((await readFile(second, "utf8")).match(/SESSION_SECRET=(.*)/)![1], contents.match(/SESSION_SECRET=(.*)/)![1]);
    assert.equal(command(path.join(dir, "invalid"), "../bad").status, 1);
    assert.equal(command(path.join(dir, "invalid2"), "test", "http://example.com").status, 1);
  } finally { await rm(dir, { recursive: true }); }
});
