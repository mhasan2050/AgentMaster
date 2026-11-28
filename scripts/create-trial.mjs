import { randomBytes } from "node:crypto";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

const usage = "Usage: node scripts/create-trial.mjs --slug SLUG --customer NAME --email EMAIL --origin HTTPS_ORIGIN --port PORT --output ABSOLUTE_PATH";

export function parseArguments(args) {
  const allowed = new Set(["slug", "customer", "email", "origin", "port", "output"]);
  const values = {};
  for (let i = 0; i < args.length; i += 2) {
    const option = args[i];
    if (!option?.startsWith("--") || !allowed.has(option.slice(2)) || args[i + 1] === undefined || args[i + 1].startsWith("--") || values[option.slice(2)] !== undefined) throw new Error(usage);
    values[option.slice(2)] = args[i + 1];
  }
  if ([...allowed].some(key => !values[key])) throw new Error(usage);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(values.slug) || values.slug.length > 40) throw new Error("Slug must be 1–40 lowercase letters, digits or hyphens, beginning and ending with a letter or digit");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email) || values.email.length > 254) throw new Error("Invalid administrator email");
  if (values.customer.length > 100 || /[\r\n]/.test(values.customer) || !values.customer.trim()) throw new Error("Invalid customer name");
  const origin = new URL(values.origin);
  if (origin.protocol !== "https:" || origin.origin !== values.origin || origin.username || origin.password) throw new Error("Origin must be a plain HTTPS origin without a trailing slash");
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Port must be between 1024 and 65535");
  if (!isAbsolute(values.output)) throw new Error("Environment file path must be absolute");
  return values;
}

export async function createTrial(values) {
  const secret = () => randomBytes(32).toString("hex");
  // Compose expands $ in environment values; quoting and escaping keep values literal.
  const quote = value => `'${value.replaceAll("'", "\\'")}'`;
  const lines = [
    `CUSTOMER_NAME=${quote(values.customer.trim())}`, `ADMIN_EMAIL=${quote(values.email.toLowerCase())}`,
    `ADMIN_PASSWORD=${secret()}`, `POSTGRES_PASSWORD=${secret()}`, `SESSION_SECRET=${secret()}`,
    `PUBLIC_ORIGIN=${quote(values.origin)}`, `PORT=${Number(values.port)}`, "COOKIE_SECURE=true", "TRUST_PROXY=true"
  ];
  const file = await open(values.output, "wx", 0o600);
  try { await file.writeFile(`${lines.join("\n")}\n`, "utf8"); }
  finally { await file.close(); }
  return { project: `agentmaster-${values.slug}`, path: values.output };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await createTrial(parseArguments(process.argv.slice(2)));
    console.log(`Created private environment file: ${result.path}\nCompose project: ${result.project}\nConfigure a TLS proxy, then start this Compose project using the environment file. The initial admin password is in the protected environment file.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not create trial configuration");
    process.exitCode = 1;
  }
}
