# @teamautomod/sdk

TypeScript client for the [AutoMod API](https://automod.xyz/developers). Types are generated from the API's
OpenAPI document, so every field matches the server.

```ts
import { AutoMod } from "@teamautomod/sdk";

const automod = new AutoMod({ token: process.env.AUTOMOD_API_KEY! });
const me = await automod.me();
const guild = automod.guild(me.guild_id);

for await (const c of guild.cases.list({ type: "ban" })) {
  console.log(c.case_number, c.user.name, c.reason);
}
```

Writes (Premium, `:write` scopes) keep the ETag so a change made in between isn't overwritten:

```ts
const { data, etag } = await guild.settings.get("levels");
await guild.settings.update("levels", { xp_rate: data.xp_rate * 2 }, { ifMatch: etag ?? undefined });
await guild.cases.addNote(12, "Checked the logs, the ban stays.");
await guild.economy.adjust("USER_ID", 500);
await guild.levels.setMember("USER_ID", { add_xp: 250 });
await guild.autoResponders.update("ID", { enabled: false });

// Pro: actions in Discord
await guild.moderation.timeout({ user_id: "USER_ID", reason: "Spam", duration_seconds: 3600 });
await guild.messages.send("CHANNEL_ID", { mode: "embeds", embeds: [{ title: "Maintenance at 18:00" }] });
```

Requests retry on 429 and 5xx (honoring `Retry-After`); POSTs carry an `Idempotency-Key`, so a retry never runs twice. Errors are `AutoModError` with `status`, `code` and
`requestId`. Keep keys on your server; never ship them to a browser.

## OAuth apps

```ts
import { OAuthApp, AutoMod } from "@teamautomod/sdk";

const app = new OAuthApp({ clientId, clientSecret, redirectUri: "https://example.com/oauth/callback" });
const { url, state, codeVerifier } = await app.createAuthorization({ scopes: ["guild:read", "levels:read"] });
// Redirect to url; on the callback check state, then:
const tokens = await app.exchangeCode(code, codeVerifier);
const guild = new AutoMod({ token: tokens.accessToken }).guild(tokens.guildId);
// Before tokens.expiresAt, and store the new refresh token every time:
const next = await app.refresh(tokens.refreshToken);
```


## Contributing

This repository is a mirror: the SDK is built together with the API and copied here on every release. Issues and
pull requests are welcome; accepted changes go into the next release. Report security issues privately as
described at https://automod.xyz/security, not in a public issue.

## License

MIT
