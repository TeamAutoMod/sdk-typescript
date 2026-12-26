import { describe, expect, it } from "vitest";
import { AutoMod } from "../src/index.ts";

const TOKEN = `amk_live_${"a".repeat(26)}_${"b".repeat(43)}`;
const event = (n: number) => ({ id: `evt_${"x".repeat(23)}${n}`, type: "case.created", version: 1, guild_id: "42", created_at: "2026-12-24T10:00:00.000Z", sequence: n, data: {} });
const sse = (text: string) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });

describe("events", () => {
  it("resumes the stream with Last-Event-ID after a drop", async () => {
    const seen: (string | null)[] = [];
    const answers = [
      sse(`retry: 1\n: connected\n\nid: 1-0\nevent: case.created\ndata: ${JSON.stringify(event(1))}\n\n`),
      sse(`id: 2-0\nevent: case.created\ndata: ${JSON.stringify(event(2))}\n\n`),
    ];
    const impl = (async (_url: URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("last-event-id"));
      return answers.shift() ?? new Promise<Response>(() => undefined);
    }) as typeof fetch;
    const guild = new AutoMod({ token: TOKEN, fetch: impl, baseUrl: "https://api.test" }).guild("42");
    const got: number[] = [];
    for await (const e of guild.events.stream()) {
      got.push(e.sequence);
      if (got.length === 2) break;
    }
    expect(got).toEqual([1, 2]);
    expect(seen).toEqual([null, "1-0"]);
  });

  it("throws when the API refuses the stream", async () => {
    const impl = (async () => new Response(JSON.stringify({ code: "plan_required", status: 403, title: "x", type: "x", request_id: "r" }), { status: 403 })) as unknown as typeof fetch;
    const guild = new AutoMod({ token: TOKEN, fetch: impl, baseUrl: "https://api.test" }).guild("42");
    await expect(guild.events.stream().next()).rejects.toMatchObject({ status: 403 });
  });
});
