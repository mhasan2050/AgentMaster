import { strict as assert } from "node:assert";
import { test } from "node:test";
import { loadConfig } from "../server/config.js";

test("rejects incomplete live provider pricing and insecure cookie configuration", () => {
  const previous = { ...process.env };
  try {
    Object.assign(process.env, {
      DATABASE_URL: "postgres://localhost/example", CUSTOMER_NAME: "Demo", ADMIN_EMAIL: "admin@example.com",
      ADMIN_PASSWORD: "long-secure-test-password", SESSION_SECRET: "a".repeat(32),
      PUBLIC_ORIGIN: "http://localhost:3000", COOKIE_SECURE: "false",
      OPENAI_API_KEY: "", ANTHROPIC_API_KEY: ""
    });
    assert.equal(loadConfig().providers.length, 0);
    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_MODEL = "test";
    process.env.OPENAI_INPUT_PRICE = "";
    assert.throws(() => loadConfig(), /positive input\/output prices/);
    process.env.OPENAI_INPUT_PRICE = "1";
    process.env.OPENAI_OUTPUT_PRICE = "2";
    assert.equal(loadConfig().providers[0].name, "openai");
    process.env.COOKIE_SECURE = "true";
    assert.throws(() => loadConfig(), /HTTPS/);
  } finally { process.env = previous; }
});
