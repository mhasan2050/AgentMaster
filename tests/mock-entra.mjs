import { createHash, createSign, generateKeyPairSync } from "node:crypto";
const tenant = "11111111-1111-1111-1111-111111111111";
const client = "22222222-2222-2222-2222-222222222222";
const issuer = `https://login.microsoftonline.com/${tenant}/v2.0`;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", use: "sig", alg: "RS256" };
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
globalThis.fetch = async (input, init = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url === `${issuer}/.well-known/openid-configuration`) {
    return Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/keys`, response_types_supported: ["code"], subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"], token_endpoint_auth_methods_supported: ["client_secret_post"] });
  }
  if (url === `${issuer}/keys`) return Response.json({ keys: [jwk] });
  if (url === `${issuer}/token`) {
    const body = new URLSearchParams(init.body);
    const data = JSON.parse(Buffer.from(body.get("code"), "base64url").toString());
    if (createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url") !== data.challenge) return Response.json({ error: "invalid_grant" }, { status: 400 });
    const now = Math.floor(Date.now() / 1000);
    const header = encode({ alg: "RS256", kid: "test-key" });
    const payload = encode({ iss: issuer, aud: data.badAudience ? "wrong-client" : client, sub: "subject",
      tid: data.badTenant ? "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" : tenant, oid: data.oid,
      nonce: data.badNonce ? "wrong" : data.nonce, iat: now, exp: now + 300 });
    const signingInput = `${header}.${payload}`;
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    const signature = data.badSignature ? Buffer.alloc(256).toString("base64url") : signer.sign(privateKey).toString("base64url");
    return Response.json({ access_token: "mock-access-token", token_type: "Bearer", id_token: `${signingInput}.${signature}` });
  }
  throw new Error(`Unexpected outbound request: ${url}`);
};
