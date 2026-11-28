import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import * as OTPAuth from "otpauth";

export type Role = "admin" | "operator" | "auditor";
export function isRole(value: unknown): value is Role {
  return value === "admin" || value === "operator" || value === "auditor";
}
export function verifyPassword(password: string, hash: string): boolean {
  const [salt, stored] = hash.split(":");
  if (!salt || !stored) return false;
  const expected = Buffer.from(stored, "hex");
  if (expected.length !== 64) return false;
  return timingSafeEqual(scryptSync(password, salt, 64), expected);
}
function key(secret: string): Buffer {
  return createHash("sha256").update("agentmaster-mfa-v1:").update(secret).digest();
}
export function encryptSecret(value: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(secret), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(part => part.toString("base64url")).join(".");
}
export function decryptSecret(value: string, secret: string): string {
  const [iv, tag, encrypted] = value.split(".").map(part => Buffer.from(part, "base64url"));
  const cipher = createDecipheriv("aes-256-gcm", key(secret), iv);
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(encrypted), cipher.final()]).toString("utf8");
}
export function createTotp(email: string): OTPAuth.TOTP {
  return new OTPAuth.TOTP({ issuer: "AgentMaster", label: email, algorithm: "SHA1", digits: 6, period: 30, secret: new OTPAuth.Secret({ size: 20 }) });
}
export function verifyTotp(secret: string, code: unknown, now = Date.now()): number | null {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return null;
  const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30 });
  const delta = totp.validate({ token: code, timestamp: now, window: 1 });
  return delta === null ? null : Math.floor(now / 30000) + delta;
}
export function recoveryHash(code: string, secret: string): string {
  return createHmac("sha256", secret).update("agentmaster-recovery:").update(code.trim().toLowerCase()).digest("hex");
}
export function createRecoveryCodes(): string[] {
  return Array.from({ length: 10 }, () => randomBytes(10).toString("hex"));
}
