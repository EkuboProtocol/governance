import { describe, expect, test } from "bun:test";
import { encodeAbiParameters, keccak256, toFunctionSelector, type Hex } from "viem";
import { config as production, type ChainId, type Config } from "../src/config";
import { TOPICS, addressTopic, type Log } from "../src/decode";
import { answer } from "../src/http";
import { activeFindings, initialState, runOnce, summary, verdict, type State } from "../src/monitor";

const NOW = Date.parse("2026-12-11T00:00:00Z");
const MIN = 60_000;
const CODE = "0x6001600055" as Hex;
const A = production.addresses;
const BLOCK_SEC: Record<ChainId, number> = { "1": 12, "100": 5, "137": 2 };

/** Test config: production addresses and rules, fixture RPC URLs and a code hash for fixture code. */
function testConfig(changes: Partial<Config> = {}): Config {
  const chains = Object.fromEntries(
    Object.entries(production.chains).map(([c, cc]) => [c, { ...cc, rpcs: [`https://a.test/${c}`, `https://b.test/${c}`] }]),
  ) as Config["chains"];
  return { ...production, chains, expectedCodeHash: { gnosisProxy: keccak256(CODE), polygonProxy: keccak256(CODE) }, ...changes };
}

type Chain = {
  head: number;
  logs: Log[];
  code?: Hex;
  /** Overrides by `${to}:${selector}` (lowercase `to`). */
  calls?: Record<string, Hex>;
};
type Fixture = {
  chains: Record<ChainId, Chain>;
  /** Hosts that fail every request. */
  down?: Set<string>;
  nowMs?: number;
};

const word = (n: bigint | number) => ("0x" + BigInt(n).toString(16).padStart(64, "0")) as Hex;
const addr = (a: string) => encodeAbiParameters([{ type: "address" }], [a as Hex]);
const sel = (s: string) => toFunctionSelector(s);
let logIndex = 0;
const log = (address: string, topics: Hex[], data: Hex, block: number, tx = word(0xbeef + logIndex)): Log => ({
  address: address as Hex,
  topics,
  data,
  blockNumber: ("0x" + block.toString(16)) as Hex,
  transactionHash: tx,
  logIndex: ("0x" + (logIndex++).toString(16)) as Hex,
});

function defaultCall(c: ChainId, to: string, selector: string, data: string): Hex {
  const proxy = c === "100" ? A.gnosisProxy : A.polygonProxy;
  const t = to.toLowerCase();
  const b = production.seedBridgeBaseline;
  if (selector === sel("owner()")) {
    if (t === A.positions.toLowerCase() || t === A.orders.toLowerCase()) return addr(proxy);
    if (t === A.stateSender.toLowerCase()) return addr(b["1:StateSender.owner"]!);
    return addr(A.l1Proxy);
  }
  if (selector === sel("l1Owner()")) return addr(A.l1Proxy);
  if (selector === sel("ownershipHandoverExpiresAt(address)")) return word(0);
  if (selector === sel("lastStateId()")) return word(0);
  if (selector === sel("fxRoot()")) return addr(A.fxRoot);
  if (selector === sel("fxChild()")) return addr(A.fxChild);
  if (selector === sel("registrations(address)")) return addr(A.fxRoot);
  if (selector === sel("implementation()"))
    return addr(c === "1" ? b["1:ForeignAMB.implementation"]! : b["100:HomeAMB.implementation"]!);
  if (selector === sel("upgradeabilityOwner()"))
    return addr(c === "1" ? b["1:ForeignAMB.upgradeabilityOwner"]! : b["100:HomeAMB.upgradeabilityOwner"]!);
  if (selector === sel("requiredBlockConfirmations()")) return word(175);
  if (selector === sel("failedStateSyncs(uint256)")) return encodeAbiParameters([{ type: "bytes" }], ["0x"]);
  if (selector === sel("failedStateSyncHashes(uint256)")) return word(0);
  throw new Error(`unexpected call ${c} ${to} ${data}`);
}

function rpcFixture(f: Fixture) {
  const calls: { host: string; chain: ChainId; method: string }[] = [];
  const nowSec = Math.floor((f.nowMs ?? NOW) / 1000);
  const fetcher = async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const c = u.pathname.slice(1) as ChainId;
    const { method, params } = JSON.parse(String(init.body)) as { method: string; params: any[] };
    calls.push({ host: u.host, chain: c, method });
    if (f.down?.has(u.host)) return new Response("bad gateway", { status: 502 });
    const ch = f.chains[c];
    const time = (n: number) => nowSec - (ch.head - n) * BLOCK_SEC[c];
    let result: unknown;
    if (method === "eth_blockNumber") result = "0x" + ch.head.toString(16);
    else if (method === "eth_getBlockByNumber") {
      const n = params[0] === "latest" ? ch.head : Number(BigInt(params[0]));
      result = { number: "0x" + n.toString(16), hash: word(n), timestamp: "0x" + time(n).toString(16) };
    } else if (method === "eth_getCode") result = ch.code ?? CODE;
    else if (method === "eth_getTransactionByHash") result = { from: A.companyKey, to: A.positions };
    else if (method === "eth_getLogs") {
      const flt = params[0];
      const addresses = (Array.isArray(flt.address) ? flt.address : [flt.address]).map((a: string) => a.toLowerCase());
      result = ch.logs.filter(
        (l) =>
          addresses.includes(l.address.toLowerCase()) &&
          BigInt(l.blockNumber) >= BigInt(flt.fromBlock) &&
          BigInt(l.blockNumber) <= BigInt(flt.toBlock) &&
          flt.topics.every((t: string | string[] | null, i: number) =>
            t === null ? true : Array.isArray(t) ? t.map((x) => x.toLowerCase()).includes(l.topics[i]?.toLowerCase() ?? "") : t.toLowerCase() === l.topics[i]?.toLowerCase(),
          ),
      );
    } else if (method === "eth_call") {
      const { to, data } = params[0] as { to: string; data: string };
      const selector = data.slice(0, 10);
      result = ch.calls?.[`${to.toLowerCase()}:${selector}`] ?? defaultCall(c, to, selector, data);
    } else throw new Error(`unexpected method ${method}`);
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  };
  return { fetcher, calls };
}

const heads = { "1": 26_602_600, "100": 49_723_200, "137": 98_822_300 } as const;
function chains(changes: Partial<Record<ChainId, Partial<Chain>>> = {}): Record<ChainId, Chain> {
  return {
    "1": { head: heads["1"], logs: [], ...changes["1"] },
    "100": { head: heads["100"], logs: [], ...changes["100"] },
    "137": { head: heads["137"], logs: [], ...changes["137"] },
  };
}

const noSleep = async () => {};
async function run(f: Fixture, cfg = testConfig(), state: State = initialState(cfg)) {
  const rpc = rpcFixture(f);
  const report = await runOnce(state, f.nowMs ?? NOW, cfg, rpc.fetcher, noSleep);
  return { state, report, cfg, calls: rpc.calls, verdict: verdict(state, f.nowMs ?? NOW, cfg) };
}

describe("healthy scan", () => {
  test("advances all cursors from the seed and reports ok", async () => {
    const { state, verdict: v, report, cfg } = await run({ chains: chains() });
    expect(v).toEqual({ ok: true, status: 200, body: "wave4-monitor-ok" });
    for (const c of ["1", "100", "137"] as const) expect(state.cursors[c]).toBe(heads[c] - cfg.chains[c].confirmations);
    expect(report.newFindings).toEqual([]);
    const s = summary(state, NOW, cfg);
    expect(s.ownersOk).toBe(true);
    expect(s.codeHashesOk).toBe(true);
    expect(s.activeFindings).toEqual([]);
    expect(s.checkedAt).toBe(new Date(NOW).toISOString());
  });

  test("Info findings (M18) are listed but never make /status fail", async () => {
    const gov = ("0x" + A.starknetGovernor.slice(2).padStart(64, "0")) as Hex;
    const l = log(A.starknetCore, [TOPICS.ConsumedMessageToL1, gov, addressTopic(A.l1Proxy)], "0x", heads["1"] - 20);
    const { state, verdict: v, cfg } = await run({ chains: chains({ "1": { logs: [l] } }) });
    expect(v.status).toBe(200);
    expect(activeFindings(state, NOW, cfg).map((f) => [f.rule, f.severity])).toEqual([["M18", "Info"]]);
  });

  test("bounded per-run window: a far-behind cursor catches up over runs and is stale meanwhile", async () => {
    const cfg = testConfig();
    const state = initialState(cfg);
    state.cursors["137"] = heads["137"] - 20_000;
    const window = cfg.chains["137"].chunk * cfg.chains["137"].maxChunksPerRun;
    const first = await run({ chains: chains() }, cfg, state);
    expect(state.cursors["137"]).toBe(heads["137"] - 20_000 + window);
    expect(first.verdict.status).toBe(503);
    expect(first.verdict.body).toStartWith("wave4-monitor-stale: 137:cursor-lag-");
    expect(first.calls.filter((c) => c.chain === "137" && c.method === "eth_getLogs").length).toBe(3 * cfg.chains["137"].maxChunksPerRun);
  });
});

describe("ownership events (post-P3)", () => {
  test("unexpected OwnershipTransferred on Positions is P1 and stays until acknowledged", async () => {
    const l = log(A.positions, [TOPICS.OwnershipTransferred, addressTopic(A.gnosisProxy), addressTopic(A.companyKey)], "0x", heads["100"] - 30);
    const { state, verdict: v, cfg } = await run({ chains: chains({ "100": { logs: [l] } }) });
    expect(v.status).toBe(503);
    expect(v.body).toStartWith("wave4-observed-fault: P1:M6:100:");
    const key = activeFindings(state, NOW, cfg)[0]!.key;

    // Still active on the next run even though the log is no longer in the scan window.
    const next = await run({ chains: chains({ "100": { logs: [l] } }), nowMs: NOW + 5 * MIN }, cfg, state);
    expect(next.verdict.status).toBe(503);

    const acked = testConfig({ acknowledgedFindings: [key] });
    const after = await run({ chains: chains(), nowMs: NOW + 10 * MIN }, acked, state);
    expect(after.verdict.status).toBe(200);
    expect(state.events).toEqual([]);
  });

  test("OwnershipHandoverRequested on Orders (Polygon) is P1", async () => {
    const l = log(A.orders, [TOPICS.OwnershipHandoverRequested, addressTopic(A.companyKey)], "0x", heads["137"] - 100);
    const { state, verdict: v, cfg } = await run({ chains: chains({ "137": { logs: [l] } }) });
    expect(v.status).toBe(503);
    const f = activeFindings(state, NOW, cfg);
    expect(f.map((x) => [x.rule, x.severity])).toEqual([["M4", "P1"]]);
    expect(f[0]!.detail?.txFrom).toBe(A.companyKey);
  });

  test("the reviewed baseline transferOwnership txs stay suppressed", async () => {
    const l = log(A.positions, [TOPICS.OwnershipTransferred, addressTopic(A.companyKey), addressTopic(A.gnosisProxy)], "0x", heads["100"] - 30, production.baselineOwnershipTxs[0] as Hex);
    const { verdict: v } = await run({ chains: chains({ "100": { logs: [l] } }) });
    expect(v.status).toBe(200);
  });

  test("an unconfirmed early warning at head is dropped once the confirmed scan passes its block", async () => {
    const block = heads["100"] - 3; // inside the 12-block confirmation window
    const l = log(A.orders, [TOPICS.OwnershipTransferred, addressTopic(A.gnosisProxy), addressTopic(A.companyKey)], "0x", block);
    const cfg = testConfig();
    const first = await run({ chains: chains({ "100": { logs: [l] } }) }, cfg);
    expect(first.verdict.body).toContain("P1:early:M6:100:");
    // Reorged out: the confirmed scan does not see it.
    const second = await run({ chains: chains({ "100": { head: heads["100"] + 20 } }), nowMs: NOW + 2 * MIN }, cfg, first.state);
    expect(second.verdict.status).toBe(200);
  });
});

describe("proxy state (M14/M15)", () => {
  test("code hash mismatch is P1 and clears when the code matches again", async () => {
    const cfg = testConfig();
    const bad = await run({ chains: chains({ "137": { code: "0x6002" } }) }, cfg);
    expect(bad.verdict.body).toBe("wave4-observed-fault: P1:M14:137");
    expect(summary(bad.state, NOW, cfg).codeHashesOk).toBe(false);
    const good = await run({ chains: chains(), nowMs: NOW + 5 * MIN }, cfg, bad.state);
    expect(good.verdict.status).toBe(200);
  });

  test("l1Owner mismatch is P1", async () => {
    const calls = { [`${A.gnosisProxy.toLowerCase()}:${sel("l1Owner()")}`]: addr(A.companyKey) };
    const { state, verdict: v, cfg } = await run({ chains: chains({ "100": { calls } }) });
    expect(v.body).toBe("wave4-observed-fault: P1:proxyOwner:100");
    expect(summary(state, NOW, cfg).ownersOk).toBe(false);
  });

  test("Positions owner() not the proxy is P1", async () => {
    const calls = { [`${A.positions.toLowerCase()}:${sel("owner()")}`]: addr(A.companyKey) };
    const { verdict: v } = await run({ chains: chains({ "137": { calls } }) });
    expect(v.body).toBe("wave4-observed-fault: P1:M15:137:positions");
  });

  test("bridge configuration change against the seeded baseline is P2", async () => {
    const calls = { [`${A.foreignAmb.toLowerCase()}:${sel("requiredBlockConfirmations()")}`]: word(10) };
    const { verdict: v } = await run({ chains: chains({ "1": { calls } }) });
    expect(v.body).toStartWith("wave4-observed-fault: P2:M16M17change:1:ForeignAMB.requiredBlockConfirmations=10");
  });
});

describe("bridge relays", () => {
  function ambSend(block: number) {
    // AMB v2 encodedData: messageId | sender | executor | gasLimit | srcLen | dstLen | dataType | src | dst | data
    const messageId = word(0xa1);
    const enc = ("0x" + messageId.slice(2) + A.l1Proxy.slice(2) + A.gnosisProxy.slice(2) + "000f4240" + "01" + "01" + "00" + "01" + "64") as Hex;
    return { messageId, log: log(A.foreignAmb, [TOPICS.UserRequestForAffirmation, messageId], encodeAbiParameters([{ type: "bytes" }], [enc]), block) };
  }

  test("an AMB message to the Gnosis proxy is P1 while none is announced, and stuck relay is P2 after 2 h", async () => {
    const cfg = testConfig({ proxyMessagesExpected: true });
    const send = ambSend(heads["1"] - 20);
    const first = await run({ chains: chains({ "1": { logs: [send.log] } }) }, cfg);
    expect(first.verdict.status).toBe(200); // Info while announced
    const later = NOW + 150 * MIN;
    const second = await run({ chains: chains({ "1": { head: heads["1"] + 750 } }), nowMs: later }, cfg, first.state);
    expect(second.verdict.body).toBe(`wave4-observed-fault: P2:M11:${send.messageId}`);

    const unannounced = await run({ chains: chains({ "1": { logs: [send.log] } }) });
    expect(unannounced.verdict.body).toBe(`wave4-observed-fault: P1:M11send:${send.messageId}`);
  });

  test("Polygon stored Fx failure: M7 event and live M13 condition, which clears when storage is cleared", async () => {
    const cfg = testConfig({ proxyMessagesExpected: true });
    const stateId = 4242n;
    const deadline = Math.floor(NOW / 1000) + 86_400;
    const message = encodeAbiParameters(
      [{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" }] }, { type: "uint64" }],
      [[{ target: A.positions as Hex, value: 0n, data: "0x" }], BigInt(deadline)],
    );
    const inner = encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "bytes" }], [A.l1Proxy as Hex, A.polygonProxy as Hex, message]);
    const synced = log(A.stateSender, [TOPICS.StateSynced, word(stateId), addressTopic(A.fxChild)], encodeAbiParameters([{ type: "bytes" }], [inner]), heads["1"] - 20);
    const committed = log(A.stateReceiver, [TOPICS.StateCommitted, word(stateId)], word(0), heads["137"] - 100);
    const stored = { [`${A.stateReceiver.toLowerCase()}:${sel("failedStateSyncHashes(uint256)")}`]: word(0xdead) };
    const first = await run({ chains: chains({ "1": { logs: [synced] }, "137": { logs: [committed], calls: stored } }) }, cfg);
    expect(first.verdict.body).toBe(`wave4-observed-fault: P1:M7:${stateId}, P1:M13:${stateId}`);

    const ack = testConfig({ proxyMessagesExpected: true, acknowledgedFindings: [`M7:${stateId}`] });
    const stillLive = await run({ chains: chains({ "137": { calls: stored } }), nowMs: NOW + 5 * MIN }, ack, first.state);
    expect(stillLive.verdict.body).toBe(`wave4-observed-fault: P1:M13:${stateId}`);

    const cleared = await run({ chains: chains(), nowMs: NOW + 10 * MIN }, ack, first.state);
    expect(cleared.verdict.status).toBe(200);
    expect(activeFindings(cleared.state, NOW + 10 * MIN, ack).map((f) => f.key)).toEqual([`M12send:${stateId}`, `M13resolved:${stateId}`]);
  });

  test("a failed M13 read never stands in for cleared storage", async () => {
    const cfg = testConfig({ proxyMessagesExpected: true });
    const state = initialState(cfg);
    state.fxWatched["7"] = { l1Block: 1, l1Time: Math.floor(NOW / 1000) - 600, tx: word(1), committed: true, success: false };
    const stored = { [`${A.stateReceiver.toLowerCase()}:${sel("failedStateSyncHashes(uint256)")}`]: word(0xdead) };
    const first = await run({ chains: chains({ "137": { calls: stored } }) }, cfg, state);
    expect(first.verdict.body).toBe("wave4-observed-fault: P1:M13:7");
    const failing = { [`${A.stateReceiver.toLowerCase()}:${sel("failedStateSyncHashes(uint256)")}`]: "0x" as Hex };
    const second = await run({ chains: chains({ "137": { calls: failing } }), nowMs: NOW + 5 * MIN }, cfg, state);
    expect(second.report.periodicError).toContain("eth_call on 137 failed");
    expect(second.verdict.body).toBe("wave4-observed-fault: P1:M13:7");
  });
});

describe("RPC failover and staleness", () => {
  test("falls back to the next RPC when the first is down", async () => {
    const { verdict: v, report, calls } = await run({ chains: chains(), down: new Set(["a.test"]) });
    expect(v.status).toBe(200);
    expect(report.rpcFailovers.length).toBeGreaterThan(0);
    expect(calls.some((c) => c.host === "b.test")).toBe(true);
  });

  test("/status turns stale 30 minutes after the last completed scan", async () => {
    const { state, cfg } = await run({ chains: chains() });
    expect(verdict(state, NOW + 30 * MIN, cfg).status).toBe(200);
    const v = verdict(state, NOW + 31 * MIN, cfg);
    expect(v.status).toBe(503);
    expect(v.body).toBe("wave4-monitor-stale: 1:last-scan-31m, 100:last-scan-31m, 137:last-scan-31m, state-reads");
  });

  test("a chain whose RPCs all fail goes stale while the others keep advancing", async () => {
    const cfg = testConfig();
    const first = await run({ chains: chains() }, cfg);
    const down = new Set(["a.test", "b.test"]);
    const polygonDown = async (url: string, init: RequestInit) =>
      new URL(url).pathname === "/137" && down.has(new URL(url).host) ? new Response("down", { status: 502 }) : rpcFixture({ chains: chains(), nowMs: NOW + 35 * MIN }).fetcher(url, init);
    const report = await runOnce(first.state, NOW + 35 * MIN, cfg, polygonDown, noSleep);
    expect(String((report.scans["137"] as { error: string }).error)).toContain("eth_blockNumber on 137 failed");
    expect(first.state.consecutiveFailures["137"]).toBe(1);
    expect(verdict(first.state, NOW + 35 * MIN, cfg).body).toBe("wave4-monitor-stale: 137:last-scan-35m, state-reads");
  });

  test("no state yet is stale", () => {
    expect(verdict(undefined, NOW, testConfig())).toEqual({ ok: false, status: 503, body: "wave4-monitor-stale: no-completed-run" });
  });
});

describe("HTTP routes", () => {
  test("/status and /summary are no-store GETs; everything else is 404", async () => {
    const { state } = await run({ chains: chains() });
    const read = async () => state;
    const status = await answer(new Request("https://wave4-monitor.ekubo.org/status"), read, NOW);
    expect(status.status).toBe(200);
    expect(await status.text()).toBe("wave4-monitor-ok\n");
    expect(status.headers.get("cache-control")).toBe("no-store");
    const sum = await answer(new Request("https://wave4-monitor.ekubo.org/summary"), read, NOW);
    expect(sum.headers.get("cache-control")).toBe("no-store");
    const body = (await sum.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["checkedAt", "cursors", "lastScanAt", "lagMinutes", "ownersOk", "codeHashesOk", "activeFindings"]);
    for (const r of [
      new Request("https://wave4-monitor.ekubo.org/status?x=1"),
      new Request("https://wave4-monitor.ekubo.org/status", { method: "POST" }),
      new Request("https://wave4-monitor.ekubo.org/"),
    ])
      expect((await answer(r, read, NOW)).status).toBe(404);
    const broken = await answer(new Request("https://wave4-monitor.ekubo.org/status"), async () => { throw new Error("x"); }, NOW);
    expect(broken.status).toBe(503);
    expect(await broken.text()).toBe("wave4-monitor-stale: state-unavailable\n");
  });
});
