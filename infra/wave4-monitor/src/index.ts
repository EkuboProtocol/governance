import { DurableObject } from "cloudflare:workers";
import { config } from "./config";
import { answer } from "./http";
import { initialState, runOnce, type State } from "./monitor";

const STATE_KEY = "state";

interface Env {
  STATE: DurableObjectNamespace<MonitorState>;
  CANARY?: string;
}

/** Holds the monitor state and runs scans one at a time. Exposes nothing mutable over HTTP. */
export class MonitorState extends DurableObject<Env> {
  private running = false;

  async read(): Promise<State | undefined> {
    return this.ctx.storage.get<State>(STATE_KEY);
  }

  async scan(scheduledAt: number): Promise<void> {
    // An overlapping cron run would scan the same blocks twice; skip it.
    if (this.running) return;
    this.running = true;
    try {
      const state = (await this.read()) ?? initialState(config);
      const report = await runOnce(state, scheduledAt, config, (url, init) => fetch(url, init));
      await this.ctx.storage.put(STATE_KEY, state);
      console.log(JSON.stringify(report));
    } finally {
      this.running = false;
    }
  }
}

const stub = (env: Env) => env.STATE.getByName("wave4");

export default {
  scheduled: (event, env) => stub(env).scan(event.scheduledTime),
  fetch: (request, env) => answer(request, () => stub(env).read(), Date.now()),
} satisfies ExportedHandler<Env>;
