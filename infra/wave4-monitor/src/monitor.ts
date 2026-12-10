/**
 * Wave 4 owner-proxy monitor, post-P3 (EKU-1067 rules M1-M18), as one bounded scheduled run.
 *
 * Read-only JSON-RPC (eth_blockNumber, eth_getLogs, eth_call, eth_getCode, eth_getBlockByNumber,
 * eth_getTransactionByHash) with per-chain RPC fallback. No keys, no transactions, no webhooks: the
 * findings are served by /status (Cloudflare Health Check) and /summary (weekly digest).
 *
 * Findings come in two kinds:
 * - events (ownership events, unexpected proxy messages, failed or foreign bridge messages, bridge
 *   configuration changes): kept until acknowledged in config (P1/P2) or for the Info retention window;
 * - conditions (owners, l1Owner, code hashes, bridge pairing, live stored Fx failures, stuck relays):
 *   recomputed from chain state every run and cleared as soon as the state recovers.
 */
import { decodeFunctionResult, encodeFunctionData, getAddress, keccak256, parseAbi, type Hex } from "viem";
import { CHAIN_IDS, type ChainId, type Config } from "./config";
import {
  TOPICS,
  addressTopic,
  decodeAffirmationCompleted,
  decodeExecuted,
  decodeFxProxyMessage,
  decodeStateCommitted,
  decodeStateSynced,
  decodeUserRequestForAffirmation,
  same,
  topicAddress,
  type Log,
} from "./decode";

export type Severity = "P1" | "P2" | "Info";
export type Finding = {
  key: string;
  severity: Severity;
  rule: string;
  chainId?: ChainId;
  title: string;
  detail?: Record<string, unknown>;
  at: string;
  /** Unconfirmed early warning at head: dropped once the confirmed cursor passes `block`. */
  early?: { chainId: ChainId; block: number };
};

type AmbPending = { l1Block: number; l1Time: number; tx: string; sender: string; affirmed?: boolean; status?: boolean };
type FxWatched = {
  l1Block: number;
  l1Time: number;
  tx: string;
  deadline?: number;
  callCount?: number;
  committed?: boolean;
  success?: boolean;
  executed?: boolean;
  resolved?: boolean;
};

export type State = {
  version: 1;
  checkedAt?: string;
  cursors: Record<string, number>;
  /** ms epoch of the last completed scan per chain. */
  lastScanAt: Record<string, number>;
  lagMinutes: Record<string, number>;
  consecutiveFailures: Record<string, number>;
  ambPending: Record<string, AmbPending>;
  fxWatched: Record<string, FxWatched>;
  periodic: {
    okAt?: number;
    ownersOk?: boolean;
    codeHashesOk?: boolean;
    readings?: Record<string, unknown>;
    conditions: Finding[];
  };
  bridge: { okAt?: number; baseline?: Record<string, string>; conditions: Finding[] };
  events: Finding[];
};

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export function initialState(cfg: Config): State {
  return {
    version: 1,
    cursors: { ...cfg.seedCursors },
    lastScanAt: {},
    lagMinutes: {},
    consecutiveFailures: {},
    ambPending: {},
    fxWatched: {},
    periodic: { conditions: [] },
    bridge: { baseline: { ...cfg.seedBridgeBaseline }, conditions: [] },
    events: [],
  };
}

const hex = (n: number) => "0x" + n.toString(16);
const num = (h: string) => Number(BigInt(h));

class Rpc {
  readonly tsCache = new Map<string, number>();
  readonly failovers: string[] = [];
  constructor(
    private readonly cfg: Config,
    private readonly fetcher: Fetcher,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  async request<R>(c: ChainId, method: string, params: unknown[]): Promise<R> {
    const errors: string[] = [];
    for (const url of this.cfg.chains[c].rpcs) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await this.fetcher(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            signal: AbortSignal.timeout(this.cfg.thresholds.rpcTimeoutMs),
          });
          const j = (await res.json()) as { result?: R; error?: { message?: string } };
          if (j.error || j.result === undefined || j.result === null)
            throw new Error(j.error?.message ?? `HTTP ${res.status} null result`);
          if (method === "eth_call" && (typeof j.result !== "string" || !j.result.startsWith("0x") || j.result === "0x"))
            throw new Error("bad eth_call result");
          if (errors.length) this.failovers.push(`${c}:${method}`);
          return j.result;
        } catch (e) {
          errors.push(`${new URL(url).host}: ${String(e).slice(0, 120)}`);
          if (attempt === 0) await this.sleep(250);
        }
      }
    }
    throw new Error(`${method} on ${c} failed: ${errors.join(" | ")}`);
  }

  blockNumber = async (c: ChainId) => num(await this.request<string>(c, "eth_blockNumber", []));

  async blockTime(c: ChainId, n: number) {
    const k = `${c}:${n}`;
    if (!this.tsCache.has(k)) {
      const b = await this.request<{ timestamp: string }>(c, "eth_getBlockByNumber", [hex(n), false]);
      this.tsCache.set(k, num(b.timestamp));
    }
    return this.tsCache.get(k)!;
  }

  getLogs = (c: ChainId, address: string | string[], topics: (string | string[] | null)[], from: number, to: number) =>
    this.request<Log[]>(c, "eth_getLogs", [{ address, topics, fromBlock: hex(from), toBlock: hex(to) }]);

  async call(c: ChainId, to: string, sig: string, args: unknown[] = [], block: string = "latest"): Promise<unknown> {
    const abi = parseAbi([sig]);
    const fn = (abi[0] as { name: string }).name;
    const data = encodeFunctionData({ abi, functionName: fn, args } as never);
    const out = await this.request<Hex>(c, "eth_call", [{ to, data }, block]);
    return decodeFunctionResult({ abi, functionName: fn, data: out } as never);
  }
}

const lkey = (l: Log) => `${l.transactionHash}:${num(l.logIndex)}`;
const ref = (l: Log) => ({ block: num(l.blockNumber), tx: l.transactionHash, logIndex: num(l.logIndex) });
const OWNERSHIP = [TOPICS.OwnershipHandoverRequested, TOPICS.OwnershipHandoverCanceled, TOPICS.OwnershipTransferred];
const MINUTE = 60_000;

export type RunReport = {
  checkedAt: string;
  scans: Record<string, unknown>;
  periodicError?: string;
  bridgeError?: string;
  newFindings: { key: string; severity: Severity; rule: string; title: string }[];
  rpcFailovers: string[];
};

/** One scheduled run. Mutates and returns `state`. */
export async function runOnce(
  state: State,
  nowMs: number,
  cfg: Config,
  fetcher: Fetcher,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<RunReport> {
  const rpc = new Rpc(cfg, fetcher, sleep);
  const A = Object.fromEntries(
    Object.entries(cfg.addresses).map(([k, v]) => [k, v.length === 42 ? getAddress(v) : v]),
  ) as Record<keyof Config["addresses"], Hex>;
  const nowIso = new Date(nowMs).toISOString();
  const nowSec = Math.floor(nowMs / 1000);
  const LABELS: Record<string, string> = {
    [A.gnosisProxy.toLowerCase()]: "Ekubo DAO owner proxy (Gnosis)",
    [A.polygonProxy.toLowerCase()]: "Ekubo DAO owner proxy (Polygon)",
    [A.l1Proxy.toLowerCase()]: "Ethereum L1 proxy (bridge-only)",
    [A.positions.toLowerCase()]: "Ekubo Positions v3.2",
    [A.orders.toLowerCase()]: "Ekubo Orders v3.2",
    [A.companyKey.toLowerCase()]: "Ekubo company key",
    [A.homeAmb.toLowerCase()]: "Gnosis HomeAMB",
    [A.foreignAmb.toLowerCase()]: "Ethereum ForeignAMB",
    [A.stateReceiver.toLowerCase()]: "Polygon StateReceiver",
    "0x0000000000000000000000000000000000000000": "zero address (renounce)",
  };
  const label = (a?: string) => (a ? `${a} (${LABELS[a.toLowerCase()] ?? "unknown"})` : "?");
  const BASELINE = new Set(cfg.baselineOwnershipTxs.map((t) => t.toLowerCase()));
  const msgsExpected = cfg.proxyMessagesExpected;
  const UNEXPECTED = " UNEXPECTED: no DAO proposal to the proxies is announced (set proxyMessagesExpected=true once one is)";
  const name = (c: ChainId) => cfg.chains[c].name;

  const newFindings: Finding[] = [];
  const known = new Set(state.events.map((f) => f.key));
  function emit(f: Omit<Finding, "at">) {
    if (known.has(f.key)) return;
    known.add(f.key);
    const finding = { ...f, at: nowIso };
    state.events.push(finding);
    newFindings.push(finding);
  }
  const early = (c: ChainId, l: Log) => ({ chainId: c, block: num(l.blockNumber) });

  // ------------------------------------------------------------ per-chain log rules

  async function ownershipEvent(c: ChainId, l: Log, isEarly: boolean) {
    if (BASELINE.has(l.transactionHash.toLowerCase())) return;
    const pre = isEarly ? "early:" : "";
    const tag = isEarly ? " [UNCONFIRMED early warning at head]" : "";
    const e = isEarly ? { early: early(c, l) } : {};
    const contract = label(l.address);
    // post-P3: the proxies own Positions/Orders; every further ownership event is P1.
    if (l.topics[0] === TOPICS.OwnershipHandoverRequested) {
      const pending = topicAddress(l.topics[1])!;
      const tx = await rpc
        .request<{ from?: string; to?: string | null } | null>(c, "eth_getTransactionByHash", [l.transactionHash])
        .catch(() => null);
      emit({
        key: `${pre}M3M4:${c}:${lkey(l)}`,
        severity: "P1",
        rule: "M4",
        chainId: c,
        title: `CRITICAL unexpected ownership handover request on ${contract} (${name(c)}): the proxy must NOT complete it${tag}`,
        detail: { contract, pendingOwner: label(pending), ...ref(l), txFrom: tx?.from, txTo: tx?.to },
        ...e,
      });
    } else if (l.topics[0] === TOPICS.OwnershipHandoverCanceled) {
      if (isEarly) return;
      emit({
        key: `M5:${c}:${lkey(l)}`,
        severity: "P1",
        rule: "M5",
        chainId: c,
        title: `Ownership handover canceled on ${contract} (${name(c)})`,
        detail: { pendingOwner: label(topicAddress(l.topics[1])), ...ref(l) },
      });
    } else if (l.topics[0] === TOPICS.OwnershipTransferred) {
      emit({
        key: `${pre}M6:${c}:${lkey(l)}`,
        severity: "P1",
        rule: "M6",
        chainId: c,
        title: `CRITICAL OwnershipTransferred on ${contract} (${name(c)}) after the proxy took ownership (post-P3: no transfer is expected)${tag}`,
        detail: { oldOwner: label(topicAddress(l.topics[1])), newOwner: label(topicAddress(l.topics[2])), ...ref(l) },
        ...e,
      });
    }
  }

  async function scanEthereum(from: number, to: number) {
    const c = "1";
    for (const l of await rpc.getLogs(c, A.foreignAmb, [TOPICS.UserRequestForAffirmation], from, to)) {
      const d = decodeUserRequestForAffirmation(l);
      if (!same(d.executor, A.gnosisProxy)) continue;
      const b = num(l.blockNumber);
      state.ambPending[d.messageId] ??= { l1Block: b, l1Time: await rpc.blockTime(c, b), tx: l.transactionHash, sender: d.sender };
      emit({
        key: `M11send:${d.messageId}`,
        severity: msgsExpected ? "Info" : "P1",
        rule: "M11",
        chainId: c,
        title: `AMB message to Gnosis proxy sent on Ethereum (relay timer 2 h started)${msgsExpected ? "" : UNEXPECTED}`,
        detail: { messageId: d.messageId, sender: label(d.sender), ...ref(l) },
      });
    }
    for (const l of await rpc.getLogs(c, A.foreignAmb, [[TOPICS.Upgraded, TOPICS.ProxyOwnershipTransferred]], from, to)) {
      emit({
        key: `M16:${c}:${lkey(l)}`,
        severity: "P2",
        rule: "M16",
        chainId: c,
        title: `ForeignAMB ${l.topics[0] === TOPICS.Upgraded ? "Upgraded" : "ProxyOwnershipTransferred"}: re-check messageSender/messageSourceChainId/requiredBlockConfirmations`,
        detail: { ...ref(l), data: l.data },
      });
    }
    for (const l of await rpc.getLogs(c, A.stateSender, [TOPICS.StateSynced, null, addressTopic(A.fxChild)], from, to)) {
      const d = decodeStateSynced(l);
      if (!same(d.receiver, A.polygonProxy)) continue;
      const id = d.stateId.toString();
      if (!same(d.rootMessageSender, A.l1Proxy)) {
        emit({
          key: `M12foreign:${id}`,
          severity: "Info",
          rule: "M12",
          chainId: c,
          title: "Fx message to Polygon proxy from a foreign root sender (proxy will reject)",
          detail: { stateId: id, rootMessageSender: d.rootMessageSender, ...ref(l) },
        });
        continue;
      }
      let msg: ReturnType<typeof decodeFxProxyMessage> | undefined;
      try {
        msg = decodeFxProxyMessage(d.message);
      } catch {}
      const b = num(l.blockNumber);
      state.fxWatched[id] ??= { l1Block: b, l1Time: await rpc.blockTime(c, b), tx: l.transactionHash, deadline: msg?.deadline, callCount: msg?.callCount };
      emit({
        key: `M12send:${id}`,
        severity: msgsExpected ? "Info" : "P1",
        rule: "M12",
        chainId: c,
        title: `DAO Fx message to Polygon proxy queued (stateId ${id} watched; commit timer 2 h)${msgsExpected ? "" : UNEXPECTED}`,
        detail: {
          stateId: id,
          deadline: msg?.deadline,
          deadlineIso: msg ? new Date(msg.deadline * 1000).toISOString() : "UNDECODABLE",
          callCount: msg?.callCount,
          ...ref(l),
        },
      });
    }
    for (const l of await rpc.getLogs(c, A.stateSender, [TOPICS.OwnershipTransferred], from, to)) {
      emit({
        key: `M17:${c}:${lkey(l)}`,
        severity: "P2",
        rule: "M17",
        chainId: c,
        title: "StateSender OwnershipTransferred",
        detail: { from: topicAddress(l.topics[1]), to: topicAddress(l.topics[2]), ...ref(l) },
      });
    }
    const gov = ("0x" + A.starknetGovernor.slice(2).padStart(64, "0")) as Hex;
    for (const l of await rpc.getLogs(c, A.starknetCore, [TOPICS.ConsumedMessageToL1, gov, addressTopic(A.l1Proxy)], from, to)) {
      emit({ key: `M18:${lkey(l)}`, severity: "Info", rule: "M18", chainId: c, title: "Ethereum L1 proxy (bridge-only) consumed a Starknet Governor message", detail: ref(l) });
    }
  }

  async function affirmation(l: Log, isEarly: boolean) {
    const c = "100";
    const d = decodeAffirmationCompleted(l);
    if (!isEarly && state.ambPending[d.messageId]) Object.assign(state.ambPending[d.messageId]!, { affirmed: true, status: d.status });
    if (!same(d.sender, A.l1Proxy)) {
      if (isEarly) return;
      emit({
        key: `M10:${lkey(l)}`,
        severity: d.status ? "P1" : "Info",
        rule: "M10",
        chainId: c,
        title: d.status
          ? "CRITICAL Gnosis proxy accepted an AMB message from a foreign sender"
          : "AMB message to Gnosis proxy from a foreign sender (rejected, status false; not M9)",
        detail: { sender: d.sender, messageId: d.messageId, ...ref(l) },
      });
    } else if (!d.status) {
      emit({
        key: `${isEarly ? "early:" : ""}M9:${d.messageId}`,
        severity: "P1",
        rule: "M9",
        chainId: c,
        title: `DAO AMB message FAILED on Gnosis (final; DAO must send a new message)${isEarly ? " [UNCONFIRMED early warning at head]" : ""}`,
        detail: { messageId: d.messageId, sender: label(d.sender), ...ref(l) },
        ...(isEarly ? { early: early(c, l) } : {}),
      });
    }
  }

  async function scanGnosis(from: number, to: number) {
    const c = "100";
    for (const l of await rpc.getLogs(c, A.gnosisProxy, [TOPICS.Executed], from, to)) {
      const d = decodeExecuted(l);
      if (state.ambPending[d.messageId]) state.ambPending[d.messageId]!.affirmed = true;
      emit({
        key: `M1:${lkey(l)}`,
        severity: msgsExpected ? "Info" : "P1",
        rule: "M1",
        chainId: c,
        title: `DAO message executed on Gnosis${msgsExpected ? "" : UNEXPECTED}`,
        detail: { messageId: d.messageId, callCount: d.callCount.toString(), relayedFromL1: !!state.ambPending[d.messageId], ...ref(l) },
      });
    }
    for (const l of await rpc.getLogs(c, [A.positions, A.orders], [OWNERSHIP], from, to)) await ownershipEvent(c, l, false);
    for (const l of await rpc.getLogs(c, A.homeAmb, [TOPICS.AffirmationCompleted, null, addressTopic(A.gnosisProxy)], from, to))
      await affirmation(l, false);
    for (const l of await rpc.getLogs(c, A.homeAmb, [[TOPICS.Upgraded, TOPICS.ProxyOwnershipTransferred]], from, to)) {
      emit({
        key: `M16:${c}:${lkey(l)}`,
        severity: "P2",
        rule: "M16",
        chainId: c,
        title: `HomeAMB ${l.topics[0] === TOPICS.Upgraded ? "Upgraded" : "ProxyOwnershipTransferred"}: re-check messageSender/messageSourceChainId/requiredBlockConfirmations`,
        detail: { ...ref(l), data: l.data },
      });
    }
  }

  function stateReceiverLog(l: Log, isEarly: boolean) {
    const c = "137";
    if (l.topics[0] === TOPICS.StateCommitted) {
      const d = decodeStateCommitted(l);
      const w = state.fxWatched[d.stateId.toString()];
      if (!w) return;
      if (!isEarly) Object.assign(w, { committed: true, success: d.success });
      if (!d.success)
        emit({
          key: `${isEarly ? "early:" : ""}M7:${d.stateId}`,
          severity: "P1",
          rule: "M7",
          chainId: c,
          title: `Stored Fx failure for DAO message stateId ${d.stateId}: start D7 runbook (CTO decides within 24 h)${isEarly ? " [UNCONFIRMED early warning at head]" : ""}`,
          detail: { stateId: d.stateId.toString(), deadline: w.deadline, ...ref(l) },
          ...(isEarly ? { early: early(c, l) } : {}),
        });
    } else if (!isEarly) {
      const id = BigInt(l.topics[1]!).toString();
      if (!state.fxWatched[id]) return;
      const announced = cfg.announcedReplayStateIds.includes(id);
      emit({
        key: `M8:${lkey(l)}`,
        severity: announced ? "Info" : "P1",
        rule: "M8",
        chainId: c,
        title: announced ? `CTO-ordered replay of stateId ${id} executed` : `UNANNOUNCED replay of stored DAO Fx failure stateId ${id}`,
        detail: { stateId: id, ...ref(l) },
      });
    }
  }

  async function scanPolygon(from: number, to: number) {
    const c = "137";
    for (const l of await rpc.getLogs(c, A.polygonProxy, [TOPICS.Executed], from, to)) {
      const d = decodeExecuted(l);
      const id = BigInt(d.messageId).toString();
      if (state.fxWatched[id]) state.fxWatched[id]!.executed = true;
      emit({
        key: `M2:${lkey(l)}`,
        severity: msgsExpected ? "Info" : "P1",
        rule: "M2",
        chainId: c,
        title: `DAO message executed on Polygon${msgsExpected ? "" : UNEXPECTED}`,
        detail: { stateId: id, callCount: d.callCount.toString(), watched: !!state.fxWatched[id], ...ref(l) },
      });
    }
    for (const l of await rpc.getLogs(c, [A.positions, A.orders], [OWNERSHIP], from, to)) await ownershipEvent(c, l, false);
    for (const l of await rpc.getLogs(c, A.stateReceiver, [[TOPICS.StateCommitted, TOPICS.StateSyncReplay]], from, to))
      stateReceiverLog(l, false);
  }

  async function earlyWarnings(c: ChainId, from: number, to: number) {
    if (from > to) return;
    if (c === "100" || c === "137")
      for (const l of await rpc.getLogs(c, [A.positions, A.orders], [OWNERSHIP], from, to)) await ownershipEvent(c, l, true);
    if (c === "100")
      for (const l of await rpc.getLogs(c, A.homeAmb, [TOPICS.AffirmationCompleted, null, addressTopic(A.gnosisProxy)], from, to))
        await affirmation(l, true);
    if (c === "137" && Object.keys(state.fxWatched).length > 0) {
      const ids = Object.keys(state.fxWatched).map((id) => ("0x" + BigInt(id).toString(16).padStart(64, "0")) as Hex);
      for (const l of await rpc.getLogs(c, A.stateReceiver, [TOPICS.StateCommitted, ids], from, to)) stateReceiverLog(l, true);
    }
  }

  const scanners: Record<ChainId, (from: number, to: number) => Promise<void>> = { "1": scanEthereum, "100": scanGnosis, "137": scanPolygon };
  const scans: Record<string, unknown> = {};

  // Ethereum first: it registers the AMB/Fx messages the Gnosis and Polygon rules attribute.
  const scanChain = async (c: ChainId) => {
      const cc = cfg.chains[c];
      try {
        const head = await rpc.blockNumber(c);
        const safe = head - cc.confirmations;
        const start = (state.cursors[c] ?? safe) + 1;
        const end = Math.min(safe, start + cc.chunk * cc.maxChunksPerRun - 1);
        for (let a = start; a <= end; a += cc.chunk) {
          const b = Math.min(end, a + cc.chunk - 1);
          await scanners[c](a, b);
          state.cursors[c] = b;
        }
        state.cursors[c] ??= safe;
        const caughtUp = state.cursors[c]! >= safe;
        if (caughtUp) await earlyWarnings(c, safe + 1, head);
        const lag = (nowSec - (await rpc.blockTime(c, state.cursors[c]!))) / 60;
        state.lagMinutes[c] = Math.round(lag * 10) / 10;
        state.consecutiveFailures[c] = 0;
        state.lastScanAt[c] = nowMs;
        scans[c] = { head, safe, scannedFrom: start, scannedTo: state.cursors[c], caughtUp, lagMinutes: state.lagMinutes[c] };
      } catch (e) {
        state.consecutiveFailures[c] = (state.consecutiveFailures[c] ?? 0) + 1;
        scans[c] = { error: String(e).slice(0, 300), consecutiveFailures: state.consecutiveFailures[c], cursor: state.cursors[c] };
      }
  };
  await scanChain("1");
  await Promise.all([scanChain("100"), scanChain("137")]);

  // Early warnings are superseded once the confirmed scan has passed their block.
  state.events = state.events.filter((f) => !f.early || f.early.block > (state.cursors[f.early.chainId] ?? 0));

  // ------------------------------------------------------------ periodic state reads (every run)

  let periodicError: string | undefined;
  try {
    const conditions: Finding[] = [];
    const cond = (f: Omit<Finding, "at">) => conditions.push({ ...f, at: nowIso });
    const r: Record<string, unknown> = { at: nowIso };
    let ownersOk = true;
    let codeHashesOk = true;
    await Promise.all(
      (["100", "137"] as const).map(async (c) => {
        const key = c === "100" ? "gnosisProxy" : "polygonProxy";
        const proxy = A[key];
        const code = await rpc.request<Hex>(c, "eth_getCode", [proxy, "latest"]);
        const hash = code === "0x" ? null : keccak256(code);
        const expected = cfg.expectedCodeHash[key];
        r[`M14:${c}`] = { proxy, codeHash: hash ?? "no code", expected };
        if (hash !== expected) {
          codeHashesOk = false;
          cond({ key: `M14:${c}`, severity: "P1", rule: "M14", chainId: c, title: `Proxy runtime code hash mismatch on ${name(c)}`, detail: { proxy, codeHash: hash ?? "no code", expected } });
        }
        const [owner, l1Owner] = (await Promise.all([
          rpc.call(c, proxy, "function owner() view returns (address)"),
          rpc.call(c, proxy, "function l1Owner() view returns (address)"),
        ])) as [string, string];
        r[`proxyOwner:${c}`] = { owner, l1Owner };
        if (!same(owner, A.l1Proxy) || !same(l1Owner, A.l1Proxy)) {
          ownersOk = false;
          cond({ key: `proxyOwner:${c}`, severity: "P1", rule: "M14", chainId: c, title: `Proxy owner()/l1Owner() on ${name(c)} is not the Ethereum L1 proxy (bridge-only)`, detail: { owner: label(owner), l1Owner: label(l1Owner), expected: label(A.l1Proxy) } });
        }
        for (const [contract, addr] of [["positions", A.positions], ["orders", A.orders]] as const) {
          const [cOwner, pending] = (await Promise.all([
            rpc.call(c, addr, "function owner() view returns (address)"),
            rpc.call(c, addr, "function ownershipHandoverExpiresAt(address) view returns (uint256)", [proxy]),
          ])) as [string, bigint];
          r[`M15:${c}:${contract}`] = { owner: cOwner, proxyHandoverExpiresAt: pending.toString() };
          if (!same(cOwner, proxy)) {
            ownersOk = false;
            cond({ key: `M15:${c}:${contract}`, severity: "P1", rule: "M15", chainId: c, title: `${label(addr)} owner() on ${name(c)} is not the DAO owner proxy`, detail: { owner: label(cOwner), expected: label(proxy) } });
          }
        }
      }),
    );

    // M13: stored Fx failures for watched stateIds, pinned to one Polygon block (chain time, not host time).
    const failures = Object.entries(state.fxWatched).filter(([, w]) => !w.resolved && w.success === false);
    if (failures.length) {
      const block = await rpc.request<{ number: Hex; hash: Hex; timestamp: Hex }>("137", "eth_getBlockByNumber", ["latest", false]);
      const observation = { polygonBlock: num(block.number), polygonBlockHash: block.hash, polygonBlockTime: num(block.timestamp) };
      if (!Number.isSafeInteger(observation.polygonBlock) || !Number.isSafeInteger(observation.polygonBlockTime) || !/^0x[0-9a-fA-F]{64}$/.test(block.hash))
        throw new Error("Invalid Polygon block for M13 observation");
      const last = (await rpc.call("137", A.polygonProxy, "function lastStateId() view returns (uint256)", [], block.number)) as bigint;
      r["M13:137"] = { ...observation, proxyLastStateId: last.toString() };
      for (const [id, w] of failures) {
        // A failed read reaches the periodic error path; it never implies cleared storage.
        const stored = (await rpc.call("137", A.stateReceiver, "function failedStateSyncs(uint256) view returns (bytes)", [BigInt(id)], block.number)) as Hex;
        const storedHash = (await rpc.call("137", A.stateReceiver, "function failedStateSyncHashes(uint256) view returns (bytes32)", [BigInt(id)], block.number)) as Hex;
        const hasStoredFailure = stored.length > 2 || BigInt(storedHash) !== 0n;
        const expired = w.deadline !== undefined && observation.polygonBlockTime > w.deadline;
        const resolution = w.executed ? "executed" : last >= BigInt(id) ? "state-id-consumed" : expired ? "expired" : !hasStoredFailure ? "storage-cleared" : undefined;
        if (resolution) {
          w.resolved = true;
          emit({ key: `M13resolved:${id}`, severity: "Info", rule: "M13", chainId: "137", title: `Stored Fx failure for stateId ${id} no longer live`, detail: { resolution, storedBytes: (stored.length - 2) / 2, storedHash, proxyLastStateId: last.toString(), ...observation } });
        } else {
          cond({ key: `M13:${id}`, severity: "P1", rule: "M13", chainId: "137", title: `Stored Fx failure for DAO stateId ${id} is still live and unresolved (D7)`, detail: { deadline: w.deadline, deadlineIso: w.deadline ? new Date(w.deadline * 1000).toISOString() : null, storedBytes: (stored.length - 2) / 2, storedHash, ...observation } });
        }
      }
    }
    state.periodic = { okAt: nowMs, ownersOk, codeHashesOk, readings: r, conditions };
  } catch (e) {
    // Keep the last conditions: a failed read neither opens nor clears a fault.
    periodicError = String(e).slice(0, 300);
  }

  // ------------------------------------------------------------ bridge configuration (hourly)

  let bridgeError: string | undefined;
  if (!state.bridge.okAt || nowMs - state.bridge.okAt >= (cfg.thresholds.bridgeReadMinutes - 1) * MINUTE) {
    try {
      const reads: [string, Promise<unknown>][] = [
        ["137:FxChild.fxRoot", rpc.call("137", A.fxChild, "function fxRoot() view returns (address)")],
        ["1:FxRoot.fxChild", rpc.call("1", A.fxRoot, "function fxChild() view returns (address)")],
        ["1:StateSender.registrations(FxChild)", rpc.call("1", A.stateSender, "function registrations(address) view returns (address)", [A.fxChild])],
        ["1:StateSender.owner", rpc.call("1", A.stateSender, "function owner() view returns (address)")],
        ["1:ForeignAMB.implementation", rpc.call("1", A.foreignAmb, "function implementation() view returns (address)")],
        ["1:ForeignAMB.upgradeabilityOwner", rpc.call("1", A.foreignAmb, "function upgradeabilityOwner() view returns (address)")],
        ["1:ForeignAMB.requiredBlockConfirmations", rpc.call("1", A.foreignAmb, "function requiredBlockConfirmations() view returns (uint256)")],
        ["100:HomeAMB.implementation", rpc.call("100", A.homeAmb, "function implementation() view returns (address)")],
        ["100:HomeAMB.upgradeabilityOwner", rpc.call("100", A.homeAmb, "function upgradeabilityOwner() view returns (address)")],
      ];
      const values = await Promise.all(reads.map(([, p]) => p));
      const b = Object.fromEntries(reads.map(([k], i) => [k, String(values[i])]));
      const conditions: Finding[] = [];
      if (!same(b["137:FxChild.fxRoot"], A.fxRoot) || !same(b["1:FxRoot.fxChild"], A.fxChild) || !same(b["1:StateSender.registrations(FxChild)"], A.fxRoot))
        conditions.push({ key: "M17pair", severity: "P2", rule: "M17", title: "FxRoot/FxChild/StateSender registration does not match spec", detail: b, at: nowIso });
      const prev = state.bridge.baseline;
      if (prev) {
        const changed = Object.keys(b).filter((k) => prev[k] !== b[k]);
        if (changed.length)
          emit({
            key: `M16M17change:${changed.map((k) => `${k}=${b[k]}`).join(",")}`,
            severity: "P2",
            rule: changed.some((k) => k.includes("AMB")) ? "M16" : "M17",
            title: `Bridge configuration changed: ${changed.join(", ")}`,
            detail: { before: Object.fromEntries(changed.map((k) => [k, prev[k]])), after: Object.fromEntries(changed.map((k) => [k, b[k]])) },
          });
      }
      state.bridge = { okAt: nowMs, baseline: b, conditions };
    } catch (e) {
      bridgeError = String(e).slice(0, 300);
    }
  }

  // ------------------------------------------------------------ housekeeping

  const acked = new Set(cfg.acknowledgedFindings);
  const infoCutoff = nowMs - cfg.thresholds.infoRetentionDays * 86_400_000;
  state.events = state.events.filter((f) => !acked.has(f.key) && (f.severity !== "Info" || Date.parse(f.at) >= infoCutoff));
  const pruneCutoff = nowSec - 30 * 86_400;
  for (const [id, p] of Object.entries(state.ambPending)) if (p.affirmed && p.l1Time < pruneCutoff) delete state.ambPending[id];
  for (const [id, w] of Object.entries(state.fxWatched)) if ((w.resolved || w.success === true) && w.l1Time < pruneCutoff) delete state.fxWatched[id];
  state.checkedAt = nowIso;

  return {
    checkedAt: nowIso,
    scans,
    periodicError,
    bridgeError,
    newFindings: newFindings.map(({ key, severity, rule, title }) => ({ key, severity, rule, title })),
    rpcFailovers: rpc.failovers,
  };
}

/** Relay timers (M11, M12): conditions while a DAO message is in flight longer than the threshold. */
export function relayConditions(state: State, nowMs: number, cfg: Config): Finding[] {
  const nowSec = Math.floor(nowMs / 1000);
  const stuckSec = cfg.thresholds.stuckRelayMinutes * 60;
  const at = new Date(nowMs).toISOString();
  const out: Finding[] = [];
  for (const [id, p] of Object.entries(state.ambPending))
    if (!p.affirmed && nowSec - p.l1Time > stuckSec)
      out.push({ key: `M11:${id}`, severity: "P2", rule: "M11", chainId: "100", title: `AMB relay to Gnosis proxy stuck: no AffirmationCompleted ${Math.round((nowSec - p.l1Time) / 60)} min after send`, detail: { messageId: id, l1Tx: p.tx }, at });
  for (const [id, w] of Object.entries(state.fxWatched))
    if (!w.committed && !w.executed && nowSec - w.l1Time > stuckSec)
      out.push({ key: `M12stuck:${id}`, severity: "P2", rule: "M12", chainId: "137", title: `Fx state sync ${id} to Polygon proxy not committed ${Math.round((nowSec - w.l1Time) / 60)} min after send`, detail: { stateId: id, l1Tx: w.tx, deadline: w.deadline }, at });
  return out;
}

export function activeFindings(state: State, nowMs: number, cfg: Config): Finding[] {
  const acked = new Set(cfg.acknowledgedFindings);
  return [...state.events.filter((f) => !acked.has(f.key)), ...state.periodic.conditions, ...state.bridge.conditions, ...relayConditions(state, nowMs, cfg)];
}

export type Verdict = { ok: boolean; status: number; body: string };

export function verdict(state: State | undefined, nowMs: number, cfg: Config): Verdict {
  if (!state) return { ok: false, status: 503, body: "wave4-monitor-stale: no-completed-run" };
  const T = cfg.thresholds;
  const stale: string[] = [];
  for (const c of CHAIN_IDS) {
    const at = state.lastScanAt[c];
    if (at === undefined) stale.push(`${c}:never-scanned`);
    else if (at > nowMs || nowMs - at > T.staleMinutes * MINUTE) stale.push(`${c}:last-scan-${Math.round((nowMs - at) / MINUTE)}m`);
    else if ((state.lagMinutes[c] ?? Infinity) > T.staleMinutes) stale.push(`${c}:cursor-lag-${Math.round(state.lagMinutes[c]!)}m`);
  }
  const p = state.periodic.okAt;
  if (p === undefined || p > nowMs || nowMs - p > T.periodicStaleMinutes * MINUTE) stale.push("state-reads");
  const b = state.bridge.okAt;
  if (b === undefined || b > nowMs || nowMs - b > T.bridgeStaleMinutes * MINUTE) stale.push("bridge-config-reads");
  const faults = activeFindings(state, nowMs, cfg).filter((f) => f.severity !== "Info");
  if (faults.length) {
    const keys = faults.map((f) => `${f.severity}:${f.key}`).join(", ");
    return { ok: false, status: 503, body: `wave4-observed-fault: ${keys}${stale.length ? ` (also stale: ${stale.join(", ")})` : ""}` };
  }
  if (stale.length) return { ok: false, status: 503, body: `wave4-monitor-stale: ${stale.join(", ")}` };
  return { ok: true, status: 200, body: "wave4-monitor-ok" };
}

export function summary(state: State | undefined, nowMs: number, cfg: Config) {
  return {
    checkedAt: state?.checkedAt ?? null,
    cursors: state?.cursors ?? {},
    lastScanAt: Object.fromEntries(Object.entries(state?.lastScanAt ?? {}).map(([c, t]) => [c, new Date(t).toISOString()])),
    lagMinutes: state?.lagMinutes ?? {},
    ownersOk: state?.periodic.ownersOk ?? null,
    codeHashesOk: state?.periodic.codeHashesOk ?? null,
    activeFindings: state ? activeFindings(state, nowMs, cfg) : [],
  };
}
