import { config } from "./config";
import { summary, verdict, type State } from "./monitor";

function reply(body: string, status: number, type = "text/plain; charset=utf-8"): Response {
  return new Response(body, {
    status,
    headers: { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

export async function answer(request: Request, read: () => Promise<State | undefined>, now: number): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== "GET" || url.search || (url.pathname !== "/status" && url.pathname !== "/summary"))
    return reply("not found\n", 404);
  let state: State | undefined;
  try {
    state = await read();
  } catch {
    return url.pathname === "/status"
      ? reply("wave4-monitor-stale: state-unavailable\n", 503)
      : reply(JSON.stringify({ error: "state-unavailable" }) + "\n", 503, "application/json");
  }
  if (url.pathname === "/summary") return reply(JSON.stringify(summary(state, now, config), null, 2) + "\n", 200, "application/json");
  const v = verdict(state, now, config);
  return reply(`${v.body}\n`, v.status);
}

