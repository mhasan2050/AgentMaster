import * as oidc from "openid-client";
import type { entraConfig } from "./config.js";

export function createEntraClient(settings: NonNullable<ReturnType<typeof entraConfig>>) {
  let configuration: Promise<oidc.Configuration> | undefined;
  async function getConfiguration() {
    if (!configuration) {
      configuration = oidc.discovery(
        new URL(`https://login.microsoftonline.com/${settings.tenant}/v2.0`),
        settings.clientId,
        settings.clientSecret
      ).then(config => {
        oidc.enableNonRepudiationChecks(config);
        return config;
      }).catch(error => {
        configuration = undefined;
        throw error;
      });
    }
    return configuration;
  }
  return {
    async authorizationUrl(state: string, nonce: string, verifier: string) {
      const config = await getConfiguration();
      return oidc.buildAuthorizationUrl(config, {
        redirect_uri: settings.callbackUrl, response_type: "code", scope: "openid",
        state, nonce, code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: "S256"
      });
    },
    async authenticate(url: URL, state: string, nonce: string, verifier: string) {
      const tokens = await oidc.authorizationCodeGrant(await getConfiguration(), url, {
        expectedState: state, expectedNonce: nonce, pkceCodeVerifier: verifier, idTokenExpected: true
      });
      const claims = tokens.claims();
      if (!claims || claims.tid !== settings.tenant || typeof claims.oid !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(claims.oid)) {
        throw new Error("Entra token tenant or object ID is invalid");
      }
      return claims.oid.toLowerCase();
    }
  };
}
