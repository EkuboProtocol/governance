import { bindings, defineConfig, exports, triggers } from "cf/config";

// Wave 4 Gnosis/Polygon DAO owner-proxy monitor (l1_proxy/WAVE4.md). Built and deployed only with `cf`
// from this directory. `--mode canary` deploys an isolated copy with its own Durable Object state.
export default defineConfig(({ mode }) => {
  if (mode && mode !== "production" && mode !== "canary") throw new Error("Unknown wave4 monitor deployment mode");
  const name = mode === "canary" ? "wave4-monitor-canary" : "wave4-monitor";
  return {
    accountId: "33bdfdfdcdce2c31ff2b755dd113664f",
    worker: {
      name,
      compatibilityDate: "2026-11-01",
      entrypoint: "src/index.ts",
      workersDev: false,
      previewUrls: false,
      observability: { enabled: true, logs: { invocationLogs: false } },
      domains: [`${name}.ekubo.org`],
      triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
      exports: { MonitorState: exports.durableObject({ storage: "sqlite" }) },
      env: {
        STATE: bindings.durableObject({ worker: name, exportName: "MonitorState" }),
        CANARY: mode === "canary" ? bindings.text("1") : undefined,
      },
    },
  };
});
