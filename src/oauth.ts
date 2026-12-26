// OAuth apps: send members to AutoMod's consent page, then trade the code for tokens. Uses only
// fetch and WebCrypto, so it runs in Node 18+, Deno, Bun and Workers. Keep the client secret and
// the tokens on your server.

export interface OAuthAppOptions {
  clientId: string;
  // `amo_cs_...`
  clientSecret: string;
  // Exactly one of the redirect URIs registered for the app.
  redirectUri: string;
  baseUrl?: string;
  authorizeUrl?: string;
  fetch?: typeof fetch;
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  // When the access token stops working.
  expiresAt: Date;
  scopes: string[];
  guildId: string;
}

export interface Authorization {
  url: string;
  // Store both until the member comes back; check `state` before exchanging the code.
  state: string;
  codeVerifier: string;
}

export class OAuthError extends Error {
  constructor(readonly error: string, description: string, readonly status: number) {
    super(description || error);
    this.name = "OAuthError";
  }
}

export class OAuthApp {
  private readonly baseUrl: string;
  private readonly authorizeUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: OAuthAppOptions) {
    if (!options.clientSecret.startsWith("amo_cs_")) throw new Error("Expected the app's client secret (amo_cs_...)");
    this.baseUrl = (options.baseUrl ?? "https://api.automod.xyz").replace(/\/$/, "");
    this.authorizeUrl = options.authorizeUrl ?? "https://automod.xyz/oauth/authorize";
    this.fetchImpl = options.fetch ?? fetch;
  }

  // The URL to send the member to. Pass `guildId` to preselect a server.
  async createAuthorization(input: { scopes: string[]; guildId?: string; state?: string }): Promise<Authorization> {
    const codeVerifier = randomString(48);
    const state = input.state ?? randomString(24);
    const challenge = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier))));
    const url = new URL(this.authorizeUrl);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.options.clientId);
    url.searchParams.set("redirect_uri", this.options.redirectUri);
    url.searchParams.set("scope", input.scopes.join(" "));
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    if (input.guildId) url.searchParams.set("guild_id", input.guildId);
    return { url: url.toString(), state, codeVerifier };
  }

  exchangeCode(code: string, codeVerifier: string): Promise<TokenSet> {
    return this.token({ grant_type: "authorization_code", code, redirect_uri: this.options.redirectUri, code_verifier: codeVerifier });
  }

  // Store the new refresh token every time: the old one stops working, and using it again revokes
  // every token of the authorization.
  refresh(refreshToken: string, scopes?: string[]): Promise<TokenSet> {
    return this.token({ grant_type: "refresh_token", refresh_token: refreshToken, ...(scopes ? { scope: scopes.join(" ") } : {}) });
  }

  async revoke(token: string): Promise<void> {
    await this.post("/oauth/revoke", { token });
  }

  // Servers the app is added to.
  async *installations(): AsyncGenerator<{ guild_id: string; scopes: string[]; added_by: string; added_at: string }> {
    let after: string | null = null;
    do {
      const query: string = after ? `?after=${encodeURIComponent(after)}` : "";
      const res = await this.fetchImpl(`${this.baseUrl}/oauth/installations${query}`, { headers: { authorization: this.basic(), accept: "application/json" } });
      const body = (await res.json()) as { data: { guild_id: string; scopes: string[]; added_by: string; added_at: string }[]; next_after: string | null; error?: string; error_description?: string };
      if (!res.ok) throw new OAuthError(body.error ?? "request_failed", body.error_description ?? "", res.status);
      yield* body.data;
      after = body.next_after;
    } while (after);
  }

  private async token(form: Record<string, string>): Promise<TokenSet> {
    const body = (await this.post("/oauth/token", form)) as { access_token: string; refresh_token: string; expires_in: number; scope: string; guild_id: string };
    return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: new Date(Date.now() + body.expires_in * 1000), scopes: body.scope.split(" ").filter(Boolean), guildId: body.guild_id };
  }

  private async post(path: string, form: Record<string, string>): Promise<unknown> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { authorization: this.basic(), "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
    });
    const text = await res.text();
    const body = text ? (JSON.parse(text) as Record<string, string>) : {};
    if (!res.ok) throw new OAuthError(body.error ?? "request_failed", body.error_description ?? "", res.status);
    return body;
  }

  private basic(): string {
    return `Basic ${btoa(`${encodeURIComponent(this.options.clientId)}:${encodeURIComponent(this.options.clientSecret)}`)}`;
  }
}

function randomString(bytes: number): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

function base64Url(bytes: Uint8Array): string {
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
