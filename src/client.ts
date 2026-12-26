import type { components, operations } from "./schema.ts";
import { readEventStream, type StreamOptions, type StreamedEvent } from "./events.ts";

// Thin, typed client. Types come from openapi.json (`npm run sdk:types`), so they match the
// server exactly; this file adds auth, retries, errors and pagination.

type Op = keyof operations;
type Json<O extends Op, S extends number = 200> = operations[O]["responses"] extends Record<S, { content: { "application/json": infer B } }> ? B : never;
type Query<O extends Op> = operations[O]["parameters"] extends { query?: infer Q } ? NonNullable<Q> : never;
type Body<O extends Op> = operations[O] extends { requestBody?: { content: { "application/json": infer B } } } ? B : never;
type Item<O extends Op> = Json<O> extends { data: (infer I)[] } ? I : never;

export type Problem = components["schemas"]["Problem"];

export class AutoModError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly problem: Problem | null;
  readonly retryAfter: number | null;

  constructor(status: number, problem: Problem | null, retryAfter: number | null) {
    super(problem?.detail ?? problem?.title ?? `Request failed with status ${status}`);
    this.name = "AutoModError";
    this.status = status;
    this.code = problem?.code ?? "unknown";
    this.requestId = problem?.request_id ?? null;
    this.problem = problem;
    this.retryAfter = retryAfter;
  }
}

export interface AutoModOptions {
  // Server API key (`amk_live_...`) or an OAuth access token (`amo_at_...`). Keep it on your server.
  token: string;
  baseUrl?: string;
  // Retries for 429 and 5xx on reads. Default 2.
  maxRetries?: number;
  // Longest wait for one retry in seconds. Longer Retry-After values throw instead. Default 30.
  maxRetryWaitSeconds?: number;
  fetch?: typeof fetch;
  userAgent?: string;
}

export interface RequestOptions {
  query?: Record<string, unknown>;
  body?: unknown;
  // ETag from a read; the write fails with 412 if the resource changed since.
  ifMatch?: string;
  idempotencyKey?: string;
}

// Settings modules and their types (GET/PATCH /guilds/{id}/config/{module}). A test checks this
// list against the API's routes.
type S = components["schemas"];
export interface SettingsModules {
  levels: S["LevelsSettings"];
  economy: S["EconomySettings"];
  invites: S["InvitesSettings"];
  welcome: S["WelcomeSettings"];
  tickets: S["TicketsSettings"];
  suggestions: S["SuggestionsSettings"];
  birthdays: S["BirthdaysSettings"];
  starboard: S["StarboardSettings"];
  verification: S["VerificationSettings"];
  logging: S["LoggingSettings"];
  boosters: S["BoostersSettings"];
  nicknames: S["NicknamesSettings"];
  utility: S["UtilitySettings"];
  "role-persistence": S["RolePersistenceSettings"];
  "join-guard": S["JoinGuardSettings"];
  "auto-publish": S["AutoPublishSettings"];
  "tag-roles": S["TagRolesSettings"];
}
export type SettingsModule = keyof SettingsModules;
// JSON Merge Patch of a settings object: any subset, `null` removes a field.
export type SettingsPatch<M extends SettingsModule> = { [K in keyof SettingsModules[M]]?: SettingsModules[M][K] | null };

export interface Paginated<T> extends AsyncIterable<T> {
  // One page; pass `next_cursor` back in to continue.
  page(): Promise<{ data: T[]; next_cursor: string | null }>;
  // Everything, up to `max` items (default 10,000).
  all(max?: number): Promise<T[]>;
}

const VERSION = "0.7.0";

export class AutoMod {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly maxRetryWait: number;
  private readonly fetchImpl: typeof fetch;
  private readonly userAgent: string;

  constructor(options: AutoModOptions) {
    if (!/^(amk_(live|test)|amo_at)_/.test(options.token)) throw new Error("Expected an AutoMod API key (amk_live_...) or access token (amo_at_...)");
    this.token = options.token;
    this.baseUrl = (options.baseUrl ?? "https://api.automod.xyz").replace(/\/$/, "");
    this.maxRetries = options.maxRetries ?? 2;
    this.maxRetryWait = options.maxRetryWaitSeconds ?? 30;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.userAgent = options.userAgent ?? `automod-sdk-js/${VERSION}`;
  }

  me(): Promise<Json<"getMe">> {
    return this.get("/v1/me");
  }

  // Everything for one server. The guild must be the server of the key.
  guild(guildId: string): GuildClient {
    return new GuildClient(this, guildId);
  }

  async get<T>(path: string, query?: Record<string, unknown>): Promise<T> {
    return (await this.request<T>("GET", path, { query })).data;
  }

  // Every call goes through here. Reads, PATCH and DELETE are safe to repeat; a POST gets an
  // Idempotency-Key (a fresh UUID unless you pass one), so its retries can't run it twice.
  async request<T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, options: RequestOptions = {}): Promise<{ data: T; etag: string | null }> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(options.query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, accept: "application/json", "user-agent": this.userAgent };
    if (options.body !== undefined) headers["content-type"] = method === "PATCH" ? "application/merge-patch+json" : "application/json";
    if (options.ifMatch) headers["if-match"] = options.ifMatch;
    if (method === "POST") headers["idempotency-key"] = options.idempotencyKey ?? globalThis.crypto.randomUUID();
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(url, { method, headers, ...(body ? { body } : {}) });
      } catch (err) {
        if (attempt < this.maxRetries) {
          await sleep(backoff(attempt));
          continue;
        }
        throw err;
      }
      if (res.ok) {
        const data = res.status === 204 ? (undefined as T) : ((await res.json()) as T);
        return { data, etag: res.headers.get("etag") };
      }
      const retryAfter = Number(res.headers.get("retry-after")) || null;
      const problem = (await res.json().catch(() => null)) as Problem | null;
      const retryable = res.status === 429 || res.status >= 500 || (res.status === 409 && method === "POST");
      const wait = retryAfter ?? backoff(attempt) / 1000;
      if (retryable && attempt < this.maxRetries && wait <= this.maxRetryWait && problem?.code !== "quota_exceeded") {
        await sleep(wait * 1000);
        continue;
      }
      throw new AutoModError(res.status, problem, retryAfter);
    }
  }

  // Opens an SSE response (events.ts reads it). Throws AutoModError when the API refuses.
  async openStream(path: string, query: Record<string, string>, lastEventId: string | undefined, signal: AbortSignal | undefined): Promise<Response> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, accept: "text/event-stream", "user-agent": this.userAgent };
    if (lastEventId) headers["last-event-id"] = lastEventId;
    const res = await this.fetchImpl(url, { headers, ...(signal ? { signal } : {}) });
    if (res.ok) return res;
    const problem = (await res.json().catch(() => null)) as Problem | null;
    throw new AutoModError(res.status, problem, Number(res.headers.get("retry-after")) || null);
  }

  paginate<O extends Op>(path: string, query: Query<O> & { limit?: number }): Paginated<Item<O>> {
    const fetchPage = (cursor?: string) => this.get<{ data: Item<O>[]; next_cursor: string | null }>(path, { ...query, ...(cursor ? { cursor } : {}) });
    const iterate = async function* (): AsyncGenerator<Item<O>> {
      let cursor: string | undefined;
      do {
        const page = await fetchPage(cursor);
        yield* page.data;
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
    };
    return {
      page: () => fetchPage((query as { cursor?: string }).cursor),
      all: async (max = 10_000) => {
        const out: Item<O>[] = [];
        for await (const item of iterate()) {
          out.push(item);
          if (out.length >= max) break;
        }
        return out;
      },
      [Symbol.asyncIterator]: iterate,
    };
  }
}

export class GuildClient {
  constructor(private readonly client: AutoMod, readonly id: string) {}

  private path(suffix = ""): string {
    return `/v1/guilds/${encodeURIComponent(this.id)}${suffix}`;
  }

  get(): Promise<Json<"getGuild">> {
    return this.client.get(this.path());
  }
  roles(): Promise<Json<"listRoles">> {
    return this.client.get(this.path("/roles"));
  }
  channels(): Promise<Json<"listChannels">> {
    return this.client.get(this.path("/channels"));
  }
  config(): Promise<Json<"getConfigOverview">> {
    return this.client.get(this.path("/config"));
  }
  member(userId: string): Promise<Json<"getMemberSummary">> {
    return this.client.get(this.path(`/members/${encodeURIComponent(userId)}`));
  }

  // Pro, scope members:roles. Roles with moderation or admin permissions are refused.
  readonly memberRoles = {
    add: async (userId: string, roleId: string): Promise<Json<"addMemberRole">> =>
      (await this.client.request<Json<"addMemberRole">>("PUT", this.path(`/members/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`))).data,
    remove: async (userId: string, roleId: string): Promise<Json<"removeMemberRole">> =>
      (await this.client.request<Json<"removeMemberRole">>("DELETE", this.path(`/members/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`))).data,
  };

  readonly appeals = {
    list: (query: Query<"listAppeals"> = {}): Promise<Json<"listAppeals">> => this.client.get(this.path("/appeals"), query),
    get: (id: string): Promise<Json<"getAppeal">> => this.client.get(this.path(`/appeals/${encodeURIComponent(id)}`)),
    decide: async (id: string, decision: "accepted" | "denied", reason = ""): Promise<Json<"decideAppeal">> =>
      (await this.client.request<Json<"decideAppeal">>("POST", this.path(`/appeals/${encodeURIComponent(id)}/decision`), { body: { decision, reason } })).data,
    ask: async (id: string, text: string): Promise<Json<"askAppealQuestion">> =>
      (await this.client.request<Json<"askAppealQuestion">>("POST", this.path(`/appeals/${encodeURIComponent(id)}/questions`), { body: { text } })).data,
  };

  readonly giveaways = {
    list: (): Promise<Json<"listGiveaways">> => this.client.get(this.path("/giveaways")),
    start: async (giveaway: Body<"createGiveaway">, options: { idempotencyKey?: string } = {}): Promise<Json<"createGiveaway", 201>> =>
      (await this.client.request<Json<"createGiveaway", 201>>("POST", this.path("/giveaways"), { body: giveaway, ...options })).data,
    end: async (id: string): Promise<Json<"endGiveaway">> =>
      (await this.client.request<Json<"endGiveaway">>("POST", this.path(`/giveaways/${encodeURIComponent(id)}/end`))).data,
  };

  readonly cases = {
    list: (query: Query<"listCases"> = {}) => this.client.paginate<"listCases">(this.path("/cases"), query),
    get: (caseNumber: number): Promise<Json<"getCase">> => this.client.get(this.path(`/cases/${caseNumber}`)),
    // A case without a Discord action, like `/case add`. The key's creator is the moderator.
    create: async (body: { user_id: string; type: Body<"createCase">["type"]; reason: string }, options: { idempotencyKey?: string } = {}): Promise<Json<"createCase", 201>> =>
      (await this.client.request<Json<"createCase", 201>>("POST", this.path("/cases"), { body, ...options })).data,
    addNote: async (caseNumber: number, text: string, options: { idempotencyKey?: string } = {}): Promise<Json<"addCaseNote", 201>> =>
      (await this.client.request<Json<"addCaseNote", 201>>("POST", this.path(`/cases/${caseNumber}/notes`), { body: { text }, ...options })).data,
    update: async (caseNumber: number, changes: { reason?: string; proof?: string }): Promise<Json<"updateCase">> =>
      (await this.client.request<Json<"updateCase">>("PATCH", this.path(`/cases/${caseNumber}`), { body: changes })).data,
    delete: async (caseNumber: number): Promise<void> => {
      await this.client.request("DELETE", this.path(`/cases/${caseNumber}`));
    },
  };

  // Module settings, the same as in the dashboard. `etag` goes into `update` as `ifMatch` so a
  // change made in between (in the dashboard or by another tool) isn't overwritten.
  readonly settings = {
    get: <M extends SettingsModule>(module: M): Promise<{ data: SettingsModules[M]; etag: string | null }> =>
      this.client.request<SettingsModules[M]>("GET", this.path(`/config/${module}`)),
    update: <M extends SettingsModule>(module: M, patch: SettingsPatch<M>, options: { ifMatch?: string } = {}): Promise<{ data: SettingsModules[M]; etag: string | null }> =>
      this.client.request<SettingsModules[M]>("PATCH", this.path(`/config/${module}`), { body: patch, ...options }),
  };

  readonly levels = {
    leaderboard: (query: Query<"listLevelLeaderboard"> = {}) => this.client.paginate<"listLevelLeaderboard">(this.path("/levels/leaderboard"), query),
    member: (userId: string): Promise<Json<"getMemberLevel">> => this.client.get(this.path(`/levels/members/${encodeURIComponent(userId)}`)),
    // One of `level` (+ `xp`), `total_xp` or `add_xp`.
    setMember: async (userId: string, change: Body<"updateMemberLevel">): Promise<Json<"updateMemberLevel">> =>
      (await this.client.request<Json<"updateMemberLevel">>("PATCH", this.path(`/levels/members/${encodeURIComponent(userId)}`), { body: change })).data,
    resetMember: async (userId: string): Promise<void> => {
      await this.client.request("DELETE", this.path(`/levels/members/${encodeURIComponent(userId)}`));
    },
  };

  // Actions in Discord (Pro, scope moderation:act). They run as the key's creator, with a case and the mod log.
  readonly moderation = {
    warn: (body: Body<"warnMember">, options: { idempotencyKey?: string } = {}) => this.act<"warnMember">("warn", body, options),
    timeout: (body: Body<"timeoutMember">, options: { idempotencyKey?: string } = {}) => this.act<"timeoutMember">("timeout", body, options),
    endTimeout: (body: Body<"endTimeout">, options: { idempotencyKey?: string } = {}) => this.act<"endTimeout">("untimeout", body, options),
    kick: (body: Body<"kickMember">, options: { idempotencyKey?: string } = {}) => this.act<"kickMember">("kick", body, options),
    ban: (body: Body<"banUser">, options: { idempotencyKey?: string } = {}) => this.act<"banUser">("ban", body, options),
    unban: (body: Body<"unbanUser">, options: { idempotencyKey?: string } = {}) => this.act<"unbanUser">("unban", body, options),
  };

  readonly messages = {
    // Only to channels on the key's list (scope messages:send). Mentions never ping.
    send: async (channelId: string, message: Body<"sendMessage">["message"], options: { idempotencyKey?: string } = {}): Promise<Json<"sendMessage", 201>> =>
      (await this.client.request<Json<"sendMessage", 201>>("POST", this.path("/messages"), { body: { channel_id: channelId, message }, ...options })).data,
  };

  private async act<O extends "warnMember" | "timeoutMember" | "endTimeout" | "kickMember" | "banUser" | "unbanUser">(action: string, body: Body<O>, options: { idempotencyKey?: string }): Promise<Json<O, 201>> {
    return (await this.client.request<Json<O, 201>>("POST", this.path(`/moderation/${action}`), { body, ...options })).data;
  }

  readonly economy = {
    balance: (userId: string): Promise<Json<"getMemberBalance">> => this.client.get(this.path(`/economy/members/${encodeURIComponent(userId)}`)),
    // Positive gives, negative takes (never below 0).
    adjust: async (userId: string, amount: number, options: { pocket?: "wallet" | "bank"; idempotencyKey?: string } = {}): Promise<Json<"createBalanceTransaction", 201>> =>
      (
        await this.client.request<Json<"createBalanceTransaction", 201>>("POST", this.path(`/economy/members/${encodeURIComponent(userId)}/transactions`), {
          body: { amount, pocket: options.pocket ?? "wallet" },
          ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        })
      ).data,
  };

  readonly customCommands = this.list<S["CustomCommand"], S["CustomCommandInput"], S["CustomCommandPatch"]>("custom-commands");
  readonly autoResponders = this.list<S["AutoResponder"], S["AutoResponderInput"], S["AutoResponderPatch"]>("auto-responders");

  private list<Item, Input, Patch>(slug: string) {
    // Paths are built per call: this runs from a field initializer, before the constructor's fields are set.
    const base = () => this.path(`/${slug}`);
    const at = (id: string) => `${base()}/${encodeURIComponent(id)}`;
    return {
      list: async (): Promise<{ data: Item[]; max: number | null }> => (await this.client.request<{ data: Item[]; max: number | null }>("GET", base())).data,
      get: (id: string) => this.client.request<Item>("GET", at(id)),
      create: (item: Input, options: { idempotencyKey?: string } = {}) => this.client.request<Item>("POST", base(), { body: item, ...options }),
      update: (id: string, patch: Patch, options: { ifMatch?: string } = {}) => this.client.request<Item>("PATCH", at(id), { body: patch, ...options }),
      delete: async (id: string): Promise<void> => {
        await this.client.request("DELETE", at(id));
      },
    };
  }

  readonly invites = {
    leaderboard: (query: Query<"listInviteLeaderboard"> = {}) => this.client.paginate<"listInviteLeaderboard">(this.path("/invites/leaderboard"), query),
    member: (userId: string): Promise<Json<"getMemberInvites">> => this.client.get(this.path(`/invites/members/${encodeURIComponent(userId)}`)),
  };

  // Events of the last 72 hours. `list` polls (pass `cursor` back as `after`); `stream` is the
  // live feed (Pro), reconnecting on its own: `for await (const event of guild.events.stream())`.
  readonly events = {
    list: (query: Query<"listEvents"> = {}): Promise<Json<"listEvents">> => this.client.get(this.path("/events"), query),
    stream: (options: StreamOptions = {}): AsyncGenerator<StreamedEvent> =>
      readEventStream((query, last, signal) => this.client.openStream(this.path("/events/stream"), query, last, signal), options),
  };

  readonly automations = {
    list: (): Promise<Json<"listAutomations">> => this.client.get(this.path("/automations")),
    get: (id: string): Promise<Json<"getAutomation">> => this.client.get(this.path(`/automations/${encodeURIComponent(id)}`)),
    setEnabled: async (id: string, enabled: boolean): Promise<Json<"updateAutomation">> =>
      (await this.client.request<Json<"updateAutomation">>("PATCH", this.path(`/automations/${encodeURIComponent(id)}`), { body: { enabled } })).data,
    // Runs an automation with the Webhook trigger (scope automations:trigger); `body` is its webhook body.
    run: async (id: string, body: Record<string, unknown> = {}, options: { idempotencyKey?: string } = {}): Promise<Json<"runAutomation", 201>> =>
      (await this.client.request<Json<"runAutomation", 201>>("POST", this.path(`/automations/${encodeURIComponent(id)}/runs`), { body: { body }, ...options })).data,
    variables: {
      list: (): Promise<Json<"listAutomationVariables">> => this.client.get(this.path("/automations/variables")),
      create: async (variable: Body<"createAutomationVariable">): Promise<Json<"createAutomationVariable", 201>> =>
        (await this.client.request<Json<"createAutomationVariable", 201>>("POST", this.path("/automations/variables"), { body: variable })).data,
      update: async (id: string, change: Body<"updateAutomationVariable">): Promise<Json<"updateAutomationVariable">> =>
        (await this.client.request<Json<"updateAutomationVariable">>("PATCH", this.path(`/automations/variables/${encodeURIComponent(id)}`), { body: change })).data,
      delete: async (id: string): Promise<void> => {
        await this.client.request("DELETE", this.path(`/automations/variables/${encodeURIComponent(id)}`));
      },
      memberValue: (id: string, userId: string): Promise<Json<"getMemberVariableValue">> =>
        this.client.get(this.path(`/automations/variables/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`)),
      setMemberValue: async (id: string, userId: string, value: unknown): Promise<Json<"setMemberVariableValue">> =>
        (await this.client.request<Json<"setMemberVariableValue">>("PUT", this.path(`/automations/variables/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`), { body: { value } })).data,
      resetMemberValue: async (id: string, userId: string): Promise<void> => {
        await this.client.request("DELETE", this.path(`/automations/variables/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`));
      },
    },
  };
}

function backoff(attempt: number): number {
  // nosemgrep: ajinabraham.njsscan.crypto.crypto_node.node_insecure_random_generator -- retry jitter
  return Math.min(8_000, 500 * 2 ** attempt) * (0.5 + Math.random() / 2);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
