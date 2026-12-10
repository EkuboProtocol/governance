# wave4-monitor

Scheduled Cloudflare Worker (`wave4-monitor.ekubo.org`, every 5 min) that monitors the Wave 4 Ekubo DAO owner
proxies on Gnosis (`AMBOwnerProxy`) and Polygon (`FxPortalOwnerProxy`): the post-P3 rules M1–M18 of the
EKU-1067 monitoring spec, ported from the former workstation monitor. Read-only JSON-RPC, no secrets, no
webhooks. State lives in the SQLite Durable Object `MonitorState`. See `l1_proxy/WAVE4.md`.

## Routes

- `GET /status` — `200 wave4-monitor-ok` only when all three chains (1, 100, 137) completed a scan within 30 min
  with their cursor less than 30 min behind head time, the per-run state reads succeeded within 30 min, the
  hourly bridge-configuration reads within 150 min, and no P1/P2 finding is active. Otherwise `503`
  `wave4-observed-fault: <severity:key>, ...` or `wave4-monitor-stale: <reasons>`. Info findings never fail it.
  Cloudflare Health Check `wave4-proxy-monitor` (zone `ekubo.org`) polls it.
- `GET /summary` — JSON `{ checkedAt, cursors, lastScanAt, lagMinutes, ownersOk, codeHashesOk, activeFindings }`
  for the weekly bridge deprecation digest. Info findings stay listed for 8 days.

Both send `cache-control: no-store`; anything else is `404`.

## Findings

- **Events** (ownership events on Positions/Orders, proxy message sends/executions while
  `proxyMessagesExpected` is `false`, failed/foreign/replayed bridge messages, bridge configuration changes)
  stay active until their key (from `/summary`) is added to `acknowledgedFindings` in `src/config.ts` and
  deployed. Unconfirmed early warnings at head drop out once the confirmed scan passes their block.
- **Conditions** (proxy code hash, `owner()`/`l1Owner()`, Positions/Orders `owner()`, FxRoot/FxChild pairing,
  live stored Fx failures (M13), stuck relays (M11/M12 after 2 h)) are recomputed every run and clear when the
  chain state recovers. A failed read keeps the previous conditions and, if it persists, makes `/status` stale.

Each run scans at most `chunk × maxChunksPerRun` (6,000) blocks per chain, `confirmations` deep (12 on 1/100,
64 on 137), with fallback across the configured public RPCs. A chain that falls behind catches up over runs
and is reported stale meanwhile.

## Develop and deploy

```
npm ci
npm test            # bun test: fixture RPCs, no network
npm run typecheck
XDG_CONFIG_HOME=$HOME/.config npx cf deploy --profile ekubo_inc --mode production   # or --mode canary
```

Production deploys run under `/home/moody/.local/bin/ekubo-production-gate`.
