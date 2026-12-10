// Wave 4 owner-proxy monitor configuration (post-P3). Ported from the workstation monitor's
// config.json (EKU-1067 spec, rules M1-M18). Everything here is public on-chain data.

export type ChainId = "1" | "100" | "137";
export const CHAIN_IDS: ChainId[] = ["1", "100", "137"];

export type ChainConfig = {
  name: string;
  rpcs: string[];
  confirmations: number;
  /** Blocks per eth_getLogs request. */
  chunk: number;
  /** Chunks per scheduled run: bounds subrequests and CPU per run; a lagging chain catches up over runs. */
  maxChunksPerRun: number;
};

export type Config = {
  addresses: {
    gnosisProxy: string;
    polygonProxy: string;
    l1Proxy: string;
    positions: string;
    orders: string;
    companyKey: string;
    homeAmb: string;
    foreignAmb: string;
    fxRoot: string;
    stateSender: string;
    fxChild: string;
    stateReceiver: string;
    starknetCore: string;
    starknetGovernor: string;
  };
  expectedCodeHash: { gnosisProxy: string; polygonProxy: string };
  /** stateIds whose StateSyncReplay the CTO ordered under D7 (M8 -> Info). */
  announcedReplayStateIds: string[];
  /** Reviewed ownership-event tx hashes (the 4 direct transferOwnership txs to the proxies, EKU-1085). */
  baselineOwnershipTxs: string[];
  /** false until a DAO proposal targeting the proxies is announced: proxy message sends/executions are P1. */
  proxyMessagesExpected: boolean;
  /**
   * Reviewed P1/P2 event findings (finding keys from /summary). An event finding stays active, and
   * /status stays 503, until its key is listed here and deployed. Condition findings (owners, code hashes,
   * live failures, stuck relays) clear on their own when the chain state recovers.
   */
  acknowledgedFindings: string[];
  chains: Record<ChainId, ChainConfig>;
  /** First cursor (last fully scanned block) per chain when the Durable Object has no state yet. */
  seedCursors: Record<ChainId, number>;
  /** Bridge configuration last read by the workstation monitor; changes against it are M16/M17 P2. */
  seedBridgeBaseline: Record<string, string>;
  thresholds: {
    /** /status is stale when a chain has not completed a scan, or its cursor lags head time, by more than this. */
    staleMinutes: number;
    /** /status is stale when the per-run state reads have not succeeded for this long. */
    periodicStaleMinutes: number;
    /** /status is stale when the hourly bridge-configuration reads have not succeeded for this long. */
    bridgeStaleMinutes: number;
    bridgeReadMinutes: number;
    stuckRelayMinutes: number;
    /** Info findings stay listed in /summary this long (the weekly digest reads them). */
    infoRetentionDays: number;
    rpcTimeoutMs: number;
  };
};

export const config: Config = {
  addresses: {
    gnosisProxy: "0xDAA3293aAb3a1dA4F63FFDf5d015bb761f84A065",
    polygonProxy: "0x6ed0533539B76D160F7A2C7630c1c85313D78dCc",
    l1Proxy: "0x1E0EF4162e42C9bF820c307218c4E41cCcA6E9CC",
    positions: "0xA2971E0C37cFdb13aE8440A0C94Ef1A1af39e326",
    orders: "0x9bB520B6192F71ec3D015C8a74F914f9c94bF794",
    companyKey: "0x00000c771f6176268d5a9846e0956c3ef58597a1",
    homeAmb: "0x75Df5AF045d91108662D8080fD1FEFAd6aA0bb59",
    foreignAmb: "0x4C36d2919e407f0Cc2Ee3c993ccF8ac26d9CE64e",
    fxRoot: "0xfe5e5D361b2ad62c541bAb87C45a0B9B018389a2",
    stateSender: "0x28e4F3a7f651294B9564800b2D01f35189A5bFbE",
    fxChild: "0x8397259c983751DAf40400790063935a11afa28a",
    stateReceiver: "0x0000000000000000000000000000000000001001",
    starknetCore: "0xc662c410C0ECf747543f5bA90660f6ABeBD9C8c4",
    starknetGovernor: "0x053499f7aa2706395060fe72d00388803fb2dcc111429891ad7b2d9dcea29acd",
  },
  expectedCodeHash: {
    gnosisProxy: "0x15bac46554937c2ba14f2252d72c37ce03a46ce19b236f5b100728f73da951c9",
    polygonProxy: "0xfd5a27dda70171125e9b039861893cfd417b6ae8ec6ac9c3ce13550cae492246",
  },
  announcedReplayStateIds: [],
  baselineOwnershipTxs: [
    "0x71df3a10468a9353a23449a4aa9d9af7f3fc11cf86824f27f766ba0dccc17791",
    "0x2733571831a082ca0e5332f866e6496eeabc7bb01af3047df61db7881fc40e4d",
    "0x84a0973eebe3cadb78dfcac96dbbcf1d18b4e44026c2ea0cc0d5ef1f68777747",
    "0xff2d65392180628b3cc514489b2153757ba208e0ed15f5ba8e1e1c49a254abcb",
  ],
  proxyMessagesExpected: false,
  acknowledgedFindings: [],
  chains: {
    "1": {
      name: "Ethereum",
      rpcs: ["https://mainnet.gateway.tenderly.co", "https://1rpc.io/eth", "https://ethereum-rpc.publicnode.com"],
      confirmations: 12,
      chunk: 2000,
      maxChunksPerRun: 3,
    },
    "100": {
      name: "Gnosis",
      rpcs: ["https://rpc.gnosischain.com", "https://gnosis-rpc.publicnode.com"],
      confirmations: 12,
      chunk: 2000,
      maxChunksPerRun: 3,
    },
    "137": {
      name: "Polygon",
      rpcs: ["https://polygon-bor-rpc.publicnode.com", "https://rpc-mainnet.matic.quiknode.pro"],
      confirmations: 64,
      chunk: 2000,
      maxChunksPerRun: 3,
    },
  },
  // Verified finalized cursors of the workstation monitor (state.json, 2026-12-10T21:37Z).
  seedCursors: { "1": 26602525, "100": 49723066, "137": 98822036 },
  seedBridgeBaseline: {
    "137:FxChild.fxRoot": "0xfe5e5D361b2ad62c541bAb87C45a0B9B018389a2",
    "1:FxRoot.fxChild": "0x8397259c983751DAf40400790063935a11afa28a",
    "1:StateSender.registrations(FxChild)": "0xfe5e5D361b2ad62c541bAb87C45a0B9B018389a2",
    "1:StateSender.owner": "0xFa7D2a996aC6350f4b56C043112Da0366a59b74c",
    "1:ForeignAMB.implementation": "0x098f51bdfb5D6d319DD4FDf06b64773d25bD1316",
    "1:ForeignAMB.upgradeabilityOwner": "0x42F38ec5A75acCEc50054671233dfAC9C0E7A3F6",
    "1:ForeignAMB.requiredBlockConfirmations": "175",
    "100:HomeAMB.implementation": "0xA033535983d1aBcc2648af730EDCb198909903D7",
    "100:HomeAMB.upgradeabilityOwner": "0x7a48Dac683DA91e4faa5aB13D91AB5fd170875bd",
  },
  thresholds: {
    staleMinutes: 30,
    periodicStaleMinutes: 30,
    bridgeStaleMinutes: 150,
    bridgeReadMinutes: 60,
    stuckRelayMinutes: 120,
    infoRetentionDays: 8,
    rpcTimeoutMs: 15_000,
  },
};
