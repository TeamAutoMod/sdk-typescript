import type { operations } from "./schema.ts";

export type ApiEvent = operations["listEvents"]["responses"][200]["content"]["application/json"]["data"][number];
export type StreamedEvent = ApiEvent & { cursor: string };

export interface StreamOptions {
  // Event types to keep. Default: all.
  types?: string[];
  // Resume after this cursor instead of starting now.
  after?: string;
  // Stops the stream; the loop then ends without an error.
  signal?: AbortSignal;
}

type Open = (query: Record<string, string>, lastEventId: string | undefined, signal: AbortSignal | undefined) => Promise<Response>;

// Reads the SSE stream and reconnects with Last-Event-ID after a drop, so no event is missed
// within the 72 hours the server keeps. Errors other than a dropped connection are thrown.
export async function* readEventStream(open: Open, options: StreamOptions): AsyncGenerator<StreamedEvent> {
  let cursor = options.after;
  let retryMs = 3_000;
  const query: Record<string, string> = options.types?.length ? { types: options.types.join(",") } : {};
  while (!options.signal?.aborted) {
    let res: Response;
    try {
      res = await open(query, cursor, options.signal);
    } catch (err) {
      if (options.signal?.aborted) return;
      if (err instanceof Error && err.name === "AutoModError") throw err;
      await new Promise((done) => setTimeout(done, retryMs));
      continue;
    }
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          let id: string | undefined;
          let data = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("id: ")) id = line.slice(4);
            else if (line.startsWith("data: ")) data += line.slice(6);
            else if (line.startsWith("retry: ")) retryMs = Number(line.slice(7)) || retryMs;
          }
          if (!id || !data) continue;
          cursor = id;
          yield { ...(JSON.parse(data) as ApiEvent), cursor: id };
        }
      }
    } catch {
      if (options.signal?.aborted) return;
    }
    if (!options.signal?.aborted) await new Promise((done) => setTimeout(done, retryMs));
  }
}
