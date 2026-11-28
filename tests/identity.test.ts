import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import * as OTPAuth from "otpauth";
import pg from "pg";
import { initialize, passwordHash } from "../server/db.js";
import { createRecoveryCodes, createTotp, decryptSecret, encryptSecret, recoveryHash, verifyPassword, verifyTotp } from "../server/identity.js";

test("authenticator secrets are encrypted and codes validate in a bounded window", () => {
  const totp = createTotp("admin@example.com");
  const key = "test-session-secret-".repeat(3);
  const encrypted = encryptSecret(totp.secret.base32, key);
  assert.notEqual(encrypted, totp.secret.base32);
  assert.equal(decryptSecret(encrypted, key), totp.secret.base32);
  assert.throws(() => decryptSecret(encrypted, "wrong-key"));
  const now = 1_800_000_000_000;
  const code = totp.generate({ timestamp: now });
  assert.equal(verifyTotp(totp.secret.base32, code, now), Math.floor(now / 30000));
  assert.equal(verifyTotp(totp.secret.base32, code, now + 90_000), null);
  const codes = createRecoveryCodes();
  assert.equal(new Set(codes).size, 10);
  assert.equal(recoveryHash(codes[0], key), recoveryHash(codes[0].toUpperCase(), key));
  assert.notEqual(recoveryHash(codes[0], key), recoveryHash(codes[1], key));
  assert.equal(verifyPassword("password", passwordHash("password")), true);
  assert.equal(verifyPassword("other", passwordHash("password")), false);
  assert.equal(OTPAuth.Secret.fromBase32(totp.secret.base32).base32, totp.secret.base32);
});

test("upgrades the legacy single-admin database without creating duplicate admins on restart", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const schema = `test_${randomBytes(8).toString("hex")}`;
  const root = new pg.Pool({ connectionString: url.toString() });
  await root.query(`CREATE SCHEMA "${schema}"`);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  const pool = new pg.Pool({ connectionString: url.toString() });
  try {
    await pool.query(`CREATE TABLE admins (id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1), email text NOT NULL, password_hash text NOT NULL);
      CREATE TABLE sessions (token_hash text PRIMARY KEY, expires_at timestamptz NOT NULL);`);
    const hash = passwordHash("legacy-password");
    await pool.query("INSERT INTO admins(email,password_hash) VALUES ($1,$2)", ["legacy@example.com", hash]);
    await pool.query("INSERT INTO sessions(token_hash,expires_at) VALUES ('old-session',now()+interval '1 hour')");
    await initialize(pool, "new@example.com", "different-password");
    await initialize(pool, "new@example.com", "different-password");
    const admins = await pool.query("SELECT id,email,password_hash,role FROM admins");
    assert.equal(admins.rowCount, 1);
    assert.equal(admins.rows[0].email, "legacy@example.com");
    assert.equal(admins.rows[0].password_hash, hash);
    assert.equal(admins.rows[0].role, "admin");
    assert.equal((await pool.query("SELECT admin_id FROM sessions WHERE token_hash='old-session'")).rows[0].admin_id, 1);
    const created = await pool.query("INSERT INTO admins(email,password_hash,role) VALUES ('operator@example.com',$1,'operator') RETURNING id", [hash]);
    assert.equal(created.rows[0].id, 2);
  } finally {
    await pool.end();
    await root.query(`DROP SCHEMA "${schema}" CASCADE`);
    await root.end();
  }
});
