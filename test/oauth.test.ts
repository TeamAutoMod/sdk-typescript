import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OAuthApp, OAuthError } from "../src/index.ts";

const options = { clientId: "AbCdEfGhIjKlMnOpQrSt", clientSecret: "amo_cs_abcdefghijkl_secret", redirectUri: "https://app.example.com/callback" };

describe("OAuthApp", () => {
  it("builds an authorization URL with an S256 challenge of the verifier", async () => {
    const app = new OAuthApp(options);
    const auth = await app.createAuthorization({ scopes: ["guild:read", "levels:read"], guildId: "111111111111111111" });
    const url = new URL(auth.url);
    expect(url.origin + url.pathname).toBe("https://automod.xyz/oauth/authorize");
    expect(url.searchParams.get("scope")).toBe("guild:read levels:read");
    expect(url.searchParams.get("state")).toBe(auth.state);
    expect(url.searchParams.get("code_challenge")).toBe(createHash("sha256").update(auth.codeVerifier).digest("base64url"));
    expect(auth.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
  });

  it("exchanges a code with HTTP Basic and a form body", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify({ access_token: "amo_at_a", refresh_token: "amo_rt_b", expires_in: 3600, scope: "guild:read", token_type: "Bearer", guild_id: "1" }), { status: 200 });
    }) as unknown as typeof fetch;
    const tokens = await new OAuthApp({ ...options, fetch: fetchImpl }).exchangeCode("the-code", "the-verifier");
    expect(tokens).toMatchObject({ accessToken: "amo_at_a", refreshToken: "amo_rt_b", scopes: ["guild:read"], guildId: "1" });
    expect(seen!.url).toBe("https://api.automod.xyz/oauth/token");
    const headers = seen!.init.headers as Record<string, string>;
    expect(Buffer.from(headers.authorization!.slice(6), "base64").toString()).toBe(`${options.clientId}:${encodeURIComponent(options.clientSecret)}`);
    expect(Object.fromEntries(new URLSearchParams(String(seen!.init.body)))).toEqual({ grant_type: "authorization_code", code: "the-code", redirect_uri: options.redirectUri, code_verifier: "the-verifier" });
  });

  it("throws OAuth errors with their code", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ error: "invalid_grant", error_description: "Used." }), { status: 400 })) as unknown as typeof fetch;
    await expect(new OAuthApp({ ...options, fetch: fetchImpl }).refresh("amo_rt_x")).rejects.toMatchObject({ error: "invalid_grant", status: 400 });
    expect(new OAuthError("x", "y", 1)).toBeInstanceOf(Error);
  });
});
