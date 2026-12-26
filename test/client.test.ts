import { describe, expect, it } from "vitest";
import { AutoMod, AutoModError } from "../src/index.ts";

const TOKEN = `amk_live_abcdefghijkl_${"a".repeat(43)}`;

function fakeFetch(responses: (Response | (() => Response))[]) {
  const calls: URL[] = [];
  const impl = (async (input: URL | string | Request) => {
    calls.push(new URL(String(input)));
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    return typeof next === "function" ? next() : next;
  }) as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("AutoMod client", () => {
  it("follows cursors until the last page", async () => {
    const { impl, calls } = fakeFetch([json({ data: [{ case_number: 3 }, { case_number: 2 }], next_cursor: "c1" }), json({ data: [{ case_number: 1 }], next_cursor: null })]);
    const client = new AutoMod({ token: TOKEN, fetch: impl, baseUrl: "https://api.test" });
    const numbers: number[] = [];
    for await (const c of client.guild("1").cases.list({ type: "ban", limit: 2 })) numbers.push(c.case_number);
    expect(numbers).toEqual([3, 2, 1]);
    expect(calls[1]!.searchParams.get("cursor")).toBe("c1");
    expect(calls[1]!.searchParams.get("type")).toBe("ban");
  });

  it("retries a 429 after Retry-After and throws problem details otherwise", async () => {
    const { impl } = fakeFetch([
      json({ code: "rate_limited", title: "Too many requests", status: 429, type: "", request_id: "r1" }, 429, { "retry-after": "0.01" }),
      json({ code: "scope_missing", title: "Scope", detail: "Needs cases:read", status: 403, type: "", request_id: "r2" }, 403),
    ]);
    const client = new AutoMod({ token: TOKEN, fetch: impl });
    const err = await client.me().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AutoModError);
    expect(err).toMatchObject({ status: 403, code: "scope_missing", requestId: "r2", message: "Needs cases:read" });
  });

  it("does not retry a used-up monthly quota", async () => {
    const { impl, calls } = fakeFetch([json({ code: "quota_exceeded", title: "Quota", status: 429, type: "", request_id: "r" }, 429, { "retry-after": "1" })]);
    await expect(new AutoMod({ token: TOKEN, fetch: impl }).me()).rejects.toMatchObject({ code: "quota_exceeded" });
    expect(calls).toHaveLength(1);
  });

  it("refuses something that is not an API key", () => {
    expect(() => new AutoMod({ token: "Bot abc" })).toThrow();
  });
});

describe("writes", () => {
  function recordingFetch(responses: Response[]) {
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = (async (input: URL | string | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return responses.shift()!;
    }) as typeof fetch;
    return { impl, calls };
  }

  it("patches settings as merge-patch with If-Match and returns the new ETag", async () => {
    const { impl, calls } = recordingFetch([json({ enabled: true, xp_rate: 2 }, 200, { etag: '"v2"' })]);
    const client = new AutoMod({ token: TOKEN, fetch: impl, baseUrl: "https://api.test" });
    const result = await client.guild("1").settings.update("levels", { xp_rate: 2 }, { ifMatch: '"v1"' });
    expect(result.etag).toBe('"v2"');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(calls[0]!.init.method).toBe("PATCH");
    expect(calls[0]!.url).toBe("https://api.test/v1/guilds/1/config/levels");
    expect(headers["content-type"]).toBe("application/merge-patch+json");
    expect(headers["if-match"]).toBe('"v1"');
  });

  it("sends the same Idempotency-Key on every retry of a POST", async () => {
    const { impl, calls } = recordingFetch([
      json({ code: "service_unavailable", title: "x", status: 503, type: "", request_id: "r" }, 503, { "retry-after": "0.01" }),
      json({ case_number: 3 }, 201),
    ]);
    const client = new AutoMod({ token: TOKEN, fetch: impl });
    await client.guild("1").cases.addNote(3, "Checked");
    const keys = calls.map((c) => (c.init.headers as Record<string, string>)["idempotency-key"]);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it("lists and members use the guild's paths", async () => {
    const { impl, calls } = recordingFetch([json({ data: [], max: 25 }), json({ id: "x", name: "hi" }, 201, { etag: '"i0"' }), json({ user_id: "1", wallet: 1, bank: 0, total: 1, opened: true, applied: 1 }, 201)]);
    const guild = new AutoMod({ token: TOKEN, fetch: impl, baseUrl: "https://api.test" }).guild("42");
    await guild.autoResponders.list();
    const created = await guild.customCommands.create({ name: "hi", description: "Says hi", ephemeral: false, nsfw: false, actions: [] } as never);
    expect(created.etag).toBe('"i0"');
    await guild.economy.adjust("1", 1);
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      "GET https://api.test/v1/guilds/42/auto-responders",
      "POST https://api.test/v1/guilds/42/custom-commands",
      "POST https://api.test/v1/guilds/42/economy/members/1/transactions",
    ]);
  });

  it("actions post to their paths", async () => {
    const { impl, calls } = recordingFetch([json({ action: "ban", user_id: "1", case_number: 3, dm_sent: null }, 201), json({ id: "9", channel_id: "5", url: "u" }, 201), json({ status: "success", duration_ms: 4 }, 201)]);
    const guild = new AutoMod({ token: TOKEN, fetch: impl, baseUrl: "https://api.test" }).guild("42");
    expect((await guild.moderation.ban({ user_id: "1", reason: "Raid" } as never)).case_number).toBe(3);
    await guild.messages.send("5", { mode: "embeds", embeds: [{ title: "Hi" }] });
    await guild.automations.run("auto-1", { order: 1 });
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      "POST https://api.test/v1/guilds/42/moderation/ban",
      "POST https://api.test/v1/guilds/42/messages",
      "POST https://api.test/v1/guilds/42/automations/auto-1/runs",
    ]);
    expect(JSON.parse(String(calls[2]?.init.body))).toEqual({ body: { order: 1 } });
  });

  it("roles, appeals and giveaways use their paths", async () => {
    const { impl, calls } = recordingFetch([json({ changed: true, has_role: true }), json({ data: [], page: 1, total_pages: 1, total: 0 }), json({ active: [], ended: [], max_active: 500 })]);
    const guild = new AutoMod({ token: TOKEN, fetch: impl, baseUrl: "https://api.test" }).guild("42");
    await guild.memberRoles.add("1", "2");
    await guild.appeals.list({ status: "pending" });
    await guild.giveaways.list();
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      "PUT https://api.test/v1/guilds/42/members/1/roles/2",
      "GET https://api.test/v1/guilds/42/appeals?status=pending",
      "GET https://api.test/v1/guilds/42/giveaways",
    ]);
  });
});
