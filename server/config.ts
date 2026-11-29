function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value || value.includes("CHANGE_ME")) throw new Error(`${name} must be configured`);
  return value;
}

export type ProviderName = "demo" | "openai" | "anthropic" | "ollama";

export type Provider = {
  name: ProviderName;
  model: string;
  key: string;
  inputPrice: number;
  outputPrice: number;
  baseUrl?: string;
};

export function entraConfig(publicOrigin: string) {
  const tenant = process.env.ENTRA_TENANT_ID?.trim() ?? "";
  const clientId = process.env.ENTRA_CLIENT_ID?.trim() ?? "";
  const clientSecret = process.env.ENTRA_CLIENT_SECRET?.trim() ?? "";
  if (!tenant && !clientId && !clientSecret) return null;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuid.test(tenant) || !uuid.test(clientId) || !clientSecret || clientSecret.includes("CHANGE_ME")) {
    throw new Error("Entra requires a tenant UUID, client UUID, and client secret");
  }
  if (new URL(publicOrigin).protocol !== "https:" && !["localhost", "127.0.0.1"].includes(new URL(publicOrigin).hostname)) {
    throw new Error("Entra requires HTTPS except for local testing");
  }
  return { tenant: tenant.toLowerCase(), clientId, clientSecret, callbackUrl: `${publicOrigin}/api/auth/entra/callback` };
}

function provider(name: "openai" | "anthropic"): Provider | null {
  const prefix = name.toUpperCase();
  const key = process.env[`${prefix}_API_KEY`]?.trim();
  if (!key) return null;
  const model = process.env[`${prefix}_MODEL`]?.trim();
  const input = process.env[`${prefix}_INPUT_PRICE`]?.trim();
  const output = process.env[`${prefix}_OUTPUT_PRICE`]?.trim();
  if (!model || !input || !output || !Number.isFinite(Number(input)) || !Number.isFinite(Number(output)) ||
      Number(input) <= 0 || Number(output) <= 0) {
    throw new Error(`${prefix} requires a model and positive input/output prices in GBP per million tokens`);
  }
  return { name, key, model, inputPrice: Number(input), outputPrice: Number(output) };
}

function ollamaProvider(): Provider | null {
  const baseUrl = process.env.OLLAMA_BASE_URL?.trim();
  const model = process.env.OLLAMA_MODEL?.trim();
  if (!baseUrl && !model) return null;
  if (!baseUrl) throw new Error("OLLAMA_BASE_URL must be configured when OLLAMA_MODEL is set");
  if (!model) throw new Error("OLLAMA_MODEL must be configured when OLLAMA_BASE_URL is set");
  let parsedUrl: URL;
  try { parsedUrl = new URL(baseUrl); } catch { throw new Error("OLLAMA_BASE_URL must be a valid HTTP(S) URL"); }
  if (!["http:", "https:"].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
    throw new Error("OLLAMA_BASE_URL must be an HTTP(S) URL without credentials, query, or fragment");
  }
  return {
    name: "ollama",
    model,
    key: "ollama",
    inputPrice: 0,
    outputPrice: 0,
    baseUrl: baseUrl.replace(/\/+$/, "")
  };
}

export function loadConfig() {
  const databaseUrl = required("DATABASE_URL");
  const customerName = required("CUSTOMER_NAME");
  const adminEmail = required("ADMIN_EMAIL").toLowerCase();
  const adminPassword = required("ADMIN_PASSWORD");
  const sessionSecret = required("SESSION_SECRET");
  const publicOrigin = required("PUBLIC_ORIGIN");
  if (adminPassword.length < 14) throw new Error("ADMIN_PASSWORD must contain at least 14 characters");
  if (sessionSecret.length < 32) throw new Error("SESSION_SECRET must contain at least 32 characters");
  const parsedOrigin = new URL(publicOrigin);
  if (parsedOrigin.origin !== publicOrigin || !["http:", "https:"].includes(parsedOrigin.protocol)) {
    throw new Error("PUBLIC_ORIGIN must be an HTTP(S) origin without a path");
  }
  const secure = process.env.COOKIE_SECURE !== "false";
  if (secure && parsedOrigin.protocol !== "https:") throw new Error("Secure cookies require an HTTPS PUBLIC_ORIGIN");
  const providers = [provider("openai"), provider("anthropic"), ollamaProvider()].filter((p): p is Provider => p !== null);
  return { databaseUrl, customerName, adminEmail, adminPassword, sessionSecret, publicOrigin, secure,
    trustProxy: process.env.TRUST_PROXY === "true", providers, entra: entraConfig(publicOrigin) };
}
