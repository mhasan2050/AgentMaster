import { AwsClient } from "aws4fetch";
import { XMLParser } from "fast-xml-parser";
import { asText, assertTextName, ConnectorError, request, safeUrl, secret, text, type Args, type Connector, type Live, type Reply } from "./common.js";

const READ_BYTES = 65536;
const xml = new XMLParser({ ignoreAttributes: true, parseTagValue: false });
const many = <T>(value: T | T[] | undefined): T[] => value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
const encodeKey = (key: string) => key.split("/").map(encodeURIComponent).join("/");

function prefixOf(values: Args): string {
  const value = text(values, "prefix", "Prefix", { max: 300, optional: true });
  if (value.startsWith("/") || /[\u0000-\u001f]/.test(value)) throw new ConnectorError("Prefix must not start with / or contain control characters");
  return value;
}
/** Model-supplied object names are always resolved beneath the administrator-approved prefix. */
function objectName(args: Args, key: string, optional: boolean): string {
  const value = args[key];
  if ((value === undefined || value === null || value === "") && optional) return "";
  if (typeof value !== "string" || !value || value.length > 900 || /[\u0000-\u001f]/.test(value) || value.split("/").includes("..")) {
    throw new ConnectorError(`${key} is invalid`);
  }
  return value;
}
function within(config: Live["config"], name: string): string {
  const prefix = String(config.prefix ?? "");
  if (!name.startsWith(prefix)) throw new ConnectorError("That object is outside the permitted prefix");
  return name;
}
function parse(body: Buffer, label: string): Record<string, unknown> {
  try {
    const data: unknown = xml.parse(body.toString("utf8"));
    if (data && typeof data === "object") return data as Record<string, unknown>;
  } catch { /* handled below */ }
  throw new ConnectorError(`${label} returned an invalid response`);
}
/** True when the stored object is larger than the part that was downloaded. */
function partial(reply: Reply): boolean {
  const match = /\/(\d+)$/.exec(reply.headers.get("content-range") ?? "");
  return reply.truncated || (!!match && Number(match[1]) > reply.body.length);
}
// A ranged read of an empty object is answered with 416 rather than an empty body.
const emptyRange = (reply: Reply, headers: Record<string, string>) => reply.status === 416 && "range" in headers;
const listParameters = { type: "object", additionalProperties: false, properties: { prefix: { type: "string", description: "Full object-name prefix to list, as returned by a previous listing" } } };

async function s3(live: Live, target: string, headers: Record<string, string> = {}, limits = {}) {
  const base = live.config.endpoint ? `${live.config.endpoint}/${live.config.bucket}` : `https://${live.config.bucket}.s3.${live.config.region}.amazonaws.com`;
  if (live.config.endpoint) await safeUrl(String(live.config.endpoint), "Endpoint");
  const client = new AwsClient({ accessKeyId: live.secrets.accessKeyId, secretAccessKey: live.secrets.secretAccessKey,
    service: "s3", region: String(live.config.region), retries: 0 });
  const signed = await client.sign(`${base}${target}`, { method: "GET", headers });
  const reply = await request(signed, "the object storage service", {}, limits);
  if (reply.status === 404) throw new ConnectorError("That bucket or object was not found");
  if (emptyRange(reply, headers)) return { ...reply, body: Buffer.alloc(0), truncated: false };
  if (reply.status < 200 || reply.status >= 300) throw new ConnectorError(`The object storage service returned HTTP ${reply.status}; check the access key and its policy`);
  return reply;
}
async function s3List(live: Live, prefix: string, max: number) {
  const data = parse((await s3(live, `/?list-type=2&max-keys=${max}&prefix=${encodeURIComponent(prefix)}`)).body, "The object storage service")
    .ListBucketResult as { Contents?: unknown; IsTruncated?: unknown } | undefined;
  if (!data) throw new ConnectorError("The object storage service returned an invalid listing");
  const objects = many(data.Contents as { Key?: unknown; Size?: unknown; LastModified?: unknown }[] | undefined)
    .filter(entry => typeof entry.Key === "string" && entry.Key.startsWith(String(live.config.prefix ?? "")))
    .map(entry => ({ key: String(entry.Key), size: Number(entry.Size) || 0, modified: String(entry.LastModified ?? "").slice(0, 40) }));
  return { objects, truncated: String(data.IsTruncated) === "true" };
}

export const s3Connector: Connector = {
  type: "s3",
  fields: [
    { key: "region", label: "AWS region", required: true, placeholder: "eu-west-1" },
    { key: "bucket", label: "Bucket name", required: true, placeholder: "company-agent-documents" },
    { key: "prefix", label: "Permitted prefix (optional)", placeholder: "reports/", help: "Agents can only list and read objects whose names start with this prefix." },
    { key: "accessKeyId", label: "Access key ID", type: "secret", required: true },
    { key: "secretAccessKey", label: "Secret access key", type: "secret", required: true },
    { key: "endpoint", label: "S3-compatible endpoint (optional)", placeholder: "https://minio.internal.example.com", help: "Leave blank for Amazon S3. Set this for MinIO or another S3-compatible service." }],
  notes: [
    "Create a dedicated IAM user whose policy only allows s3:ListBucket and s3:GetObject on this bucket and prefix. The prefix here is an additional restriction enforced by this portal, not by AWS.",
    "Access is read-only. Only plain-text objects can be read; bucket names containing dots are not supported."
  ],
  async validate(values, existing) {
    const endpoint = text(values, "endpoint", "Endpoint", { max: 300, optional: true });
    let origin = "";
    if (endpoint) {
      const url = await safeUrl(endpoint, "Endpoint");
      if (url.pathname !== "/" || url.search) throw new ConnectorError("Endpoint must not include a path or query");
      origin = url.origin;
    }
    return { config: {
      region: text(values, "region", "AWS region", { pattern: /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/ }),
      bucket: text(values, "bucket", "Bucket name", { pattern: /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/ }),
      prefix: prefixOf(values), ...(origin ? { endpoint: origin } : {})
    }, secrets: {
      accessKeyId: text({ value: secret(values, "accessKeyId", "Access key ID", existing, { max: 128 }) }, "value", "Access key ID", { pattern: /^[A-Za-z0-9]{3,128}$/ }),
      secretAccessKey: secret(values, "secretAccessKey", "Secret access key", existing, { max: 256 })
    } };
  },
  tools(config) {
    return [{
      name: "list_objects", approval: false,
      description: "List objects in the permitted part of the bucket.",
      parameters: listParameters,
      prepare: args => ({ prefix: within(config, objectName(args, "prefix", true) || String(config.prefix ?? "")) }),
      run: async (live, args) => JSON.stringify(await s3List(live, String(args.prefix), 50))
    }, {
      name: "read_object", approval: false,
      description: "Read a plain-text object using a key returned by list_objects.",
      parameters: { type: "object", required: ["key"], additionalProperties: false, properties: { key: { type: "string" } } },
      prepare: args => { const key = within(config, objectName(args, "key", false)); assertTextName(key); return { key }; },
      run: async (live, args) => {
        const reply = await s3(live, `/${encodeKey(String(args.key))}`, { range: `bytes=0-${READ_BYTES - 1}` }, { maxBytes: READ_BYTES, truncate: true });
        return asText(reply.body, partial(reply));
      }
    }];
  },
  async test(live) {
    const { objects } = await s3List(live, String(live.config.prefix ?? ""), 1);
    return `Connected. The bucket is readable${objects.length ? "" : ", but no objects match the permitted prefix"}.`;
  }
};

async function blob(live: Live, target: string, extra: string, headers: Record<string, string> = {}, limits = {}) {
  const reply = await request(`https://${live.config.account}.blob.core.windows.net/${live.config.container}${target}?${extra}${extra ? "&" : ""}${live.secrets.sasToken}`,
    "Azure Blob Storage", { headers }, limits);
  if (reply.status === 404) throw new ConnectorError("That container or blob was not found");
  if (emptyRange(reply, headers)) return { ...reply, body: Buffer.alloc(0), truncated: false };
  if (reply.status < 200 || reply.status >= 300) throw new ConnectorError(`Azure Blob Storage returned HTTP ${reply.status}; check that the SAS token is valid, unexpired and allows read and list`);
  return reply;
}
async function blobList(live: Live, prefix: string, max: number) {
  const data = parse((await blob(live, "", `restype=container&comp=list&maxresults=${max}&prefix=${encodeURIComponent(prefix)}`)).body, "Azure Blob Storage")
    .EnumerationResults as { Blobs?: { Blob?: unknown } | string; NextMarker?: unknown } | undefined;
  if (!data) throw new ConnectorError("Azure Blob Storage returned an invalid listing");
  const entries = typeof data.Blobs === "object" && data.Blobs ? many(data.Blobs.Blob as { Name?: unknown; Properties?: Record<string, unknown> }[] | undefined) : [];
  const blobs = entries.filter(entry => typeof entry.Name === "string" && entry.Name.startsWith(String(live.config.prefix ?? "")))
    .map(entry => ({ name: String(entry.Name), size: Number(entry.Properties?.["Content-Length"]) || 0, modified: String(entry.Properties?.["Last-Modified"] ?? "").slice(0, 40) }));
  return { blobs, truncated: typeof data.NextMarker === "string" && data.NextMarker.length > 0 };
}

export const azureBlob: Connector = {
  type: "azureblob",
  fields: [
    { key: "account", label: "Storage account name", required: true, placeholder: "companystorage" },
    { key: "container", label: "Container name", required: true, placeholder: "agent-documents" },
    { key: "prefix", label: "Permitted prefix (optional)", placeholder: "reports/", help: "Agents can only list and read blobs whose names start with this prefix." },
    { key: "sasToken", label: "Container SAS token (read and list only)", type: "secret", required: true, placeholder: "sv=...&sr=c&sp=rl&se=...&sig=..." }],
  notes: [
    "Generate a container-scoped SAS token (or user-delegation SAS) with only Read and List permissions and an expiry date. Account-level SAS tokens and tokens with write or delete permissions are refused.",
    "Access stops working when the token expires; edit the connection to store a new one. Only plain-text blobs can be read."
  ],
  validate(values, existing) {
    const token = secret(values, "sasToken", "SAS token", existing, { max: 2048 }).replace(/^\?/, "");
    const parameters = new URLSearchParams(token);
    const permissions = parameters.get("sp") ?? "";
    if (!parameters.get("sig") || !parameters.get("sv") || !parameters.get("se") || parameters.get("sr") !== "c" ||
        ["restype", "comp", "prefix", "maxresults", "marker", "include", "srt", "ss"].some(key => parameters.has(key))) {
      throw new ConnectorError("Provide a container-scoped SAS token (sr=c) with a signature, version and expiry");
    }
    if (!/^[rl]+$/.test(permissions) || !permissions.includes("r") || !permissions.includes("l")) {
      throw new ConnectorError("The SAS token must grant exactly Read and List permissions (sp=rl)");
    }
    return { config: {
      account: text(values, "account", "Storage account name", { pattern: /^[a-z0-9]{3,24}$/ }),
      container: text(values, "container", "Container name", { pattern: /^[a-z0-9](?:[a-z0-9]|-(?!-)){1,61}[a-z0-9]$/ }),
      prefix: prefixOf(values), expires: (parameters.get("se") ?? "").slice(0, 40)
    }, secrets: { sasToken: token } };
  },
  tools(config) {
    return [{
      name: "list_blobs", approval: false,
      description: "List blobs in the permitted part of the container.",
      parameters: listParameters,
      prepare: args => ({ prefix: within(config, objectName(args, "prefix", true) || String(config.prefix ?? "")) }),
      run: async (live, args) => JSON.stringify(await blobList(live, String(args.prefix), 50))
    }, {
      name: "read_blob", approval: false,
      description: "Read a plain-text blob using a name returned by list_blobs.",
      parameters: { type: "object", required: ["name"], additionalProperties: false, properties: { name: { type: "string" } } },
      prepare: args => { const name = within(config, objectName(args, "name", false)); assertTextName(name); return { name }; },
      run: async (live, args) => {
        const reply = await blob(live, `/${encodeKey(String(args.name))}`, "", { range: `bytes=0-${READ_BYTES - 1}` }, { maxBytes: READ_BYTES, truncate: true });
        return asText(reply.body, partial(reply));
      }
    }];
  },
  async test(live) {
    const { blobs } = await blobList(live, String(live.config.prefix ?? ""), 1);
    return `Connected. The container is readable${blobs.length ? "" : ", but no blobs match the permitted prefix"}.`;
  }
};
