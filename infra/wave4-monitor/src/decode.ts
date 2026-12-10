import { decodeAbiParameters, getAddress, type Hex } from "viem";

export const TOPICS = {
  Executed: "0x3a7a2319bce6d060c98aa49682d12788f621b7e2e68701a9a082398b39da0f97",
  OwnershipHandoverRequested: "0xdbf36a107da19e49527a7176a1babf963b4b0ff8cde35ee35d6cd8f1f9ac7e1d",
  OwnershipHandoverCanceled: "0xfa7b8eab7da67f412cc9575ed43464468f9bfbae89d1675917346ca6d8fe3c92",
  OwnershipTransferred: "0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0",
  StateCommitted: "0x5a22725590b0a51c923940223f7458512164b1113359a735e86e7f27f44791ee",
  StateSyncReplay: "0x8797144948782adcede8e04bfa0bd8fd56941e0df7508bd02a629b477f7b073a",
  StateSynced: "0x103fed9db65eac19c4d870f49ab7520fe03b99f1838e5996caf47e9e43308392",
  AffirmationCompleted: "0xe194ef610f9150a2db4110b3db5116fd623175dca3528d7ae7046a1042f84fe7",
  UserRequestForAffirmation: "0x482515ce3d9494a37ce83f18b72b363449458435fafdd7a53ddea7460fe01b58",
  ConsumedMessageToL1: "0x7a06c571aa77f34d9706c51e5d8122b5595aebeaa34233bfe866f22befb973b1",
  Upgraded: "0x4289d6195cf3c2d2174adf98d0e19d4d2d08887995b99cb7b100e7ffe795820e",
  ProxyOwnershipTransferred: "0x5a3e66efaa1e445ebd894728a69d6959842ea1e97bd79b892797106e270efcd9",
} as const;

export type Log = {
  address: Hex;
  topics: Hex[];
  data: Hex;
  blockNumber: Hex;
  transactionHash: Hex;
  logIndex: Hex;
};

export const topicAddress = (t: Hex | undefined) => (t ? getAddress(("0x" + t.slice(26)) as Hex) : undefined);
export const addressTopic = (a: string) => ("0x" + a.toLowerCase().slice(2).padStart(64, "0")) as Hex;
export const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export function decodeBool(data: Hex): boolean {
  if (data.length !== 66) throw new Error(`bool data length ${data.length}`);
  const v = BigInt(data);
  if (v > 1n) throw new Error(`bool value ${v}`);
  return v === 1n;
}

/** StateCommitted(uint256 indexed stateId, bool success) */
export function decodeStateCommitted(log: Log) {
  if (log.topics[0] !== TOPICS.StateCommitted || log.topics.length !== 2) throw new Error("not StateCommitted");
  return { stateId: BigInt(log.topics[1]!), success: decodeBool(log.data) };
}

/** AffirmationCompleted(address indexed sender, address indexed executor, bytes32 indexed messageId, bool status) */
export function decodeAffirmationCompleted(log: Log) {
  if (log.topics[0] !== TOPICS.AffirmationCompleted || log.topics.length !== 4) throw new Error("not AffirmationCompleted");
  return {
    sender: topicAddress(log.topics[1])!,
    executor: topicAddress(log.topics[2])!,
    messageId: log.topics[3]!,
    status: decodeBool(log.data),
  };
}

/**
 * UserRequestForAffirmation(bytes32 indexed messageId, bytes encodedData). AMB v2 encodedData layout:
 * messageId(32) | sender(20) | executor(20) | gasLimit(4) | srcChainIdLen(1) | dstChainIdLen(1) | dataType(1) |
 * srcChainId | dstChainId | data. Self-check: encodedData[0:32] == topic1.
 */
export function decodeUserRequestForAffirmation(log: Log) {
  if (log.topics[0] !== TOPICS.UserRequestForAffirmation) throw new Error("not UserRequestForAffirmation");
  const [enc] = decodeAbiParameters([{ type: "bytes" }], log.data);
  const hex = enc.slice(2);
  const messageId = ("0x" + hex.slice(0, 64)) as Hex;
  if (messageId.toLowerCase() !== log.topics[1]!.toLowerCase()) throw new Error("encodedData messageId != topic1");
  const sender = getAddress(("0x" + hex.slice(64, 104)) as Hex);
  const executor = getAddress(("0x" + hex.slice(104, 144)) as Hex);
  const srcLen = parseInt(hex.slice(152, 154), 16);
  const dstLen = parseInt(hex.slice(154, 156), 16);
  const p = 158;
  const srcChainId = BigInt("0x" + (hex.slice(p, p + srcLen * 2) || "0"));
  const dstChainId = BigInt("0x" + (hex.slice(p + srcLen * 2, p + srcLen * 2 + dstLen * 2) || "0"));
  return { messageId, sender, executor, srcChainId, dstChainId };
}

/** StateSynced(uint256 indexed id, address indexed contractAddress, bytes data); data = abi.encode(rootSender, receiver, message) for FxRoot. */
export function decodeStateSynced(log: Log) {
  if (log.topics[0] !== TOPICS.StateSynced) throw new Error("not StateSynced");
  const stateId = BigInt(log.topics[1]!);
  const contract = topicAddress(log.topics[2])!;
  const [data] = decodeAbiParameters([{ type: "bytes" }], log.data);
  const [rootMessageSender, receiver, message] = decodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "bytes" }],
    data,
  );
  return { stateId, contract, rootMessageSender, receiver, message };
}

/** Proxy message: abi.encode(Call[] calls, uint64 deadline) */
export function decodeFxProxyMessage(message: Hex) {
  const [calls, deadline] = decodeAbiParameters(
    [
      {
        type: "tuple[]",
        components: [
          { name: "target", type: "address" },
          { name: "value", type: "uint256" },
          { name: "data", type: "bytes" },
        ],
      },
      { type: "uint64" },
    ],
    message,
  );
  return { callCount: calls.length, deadline: Number(deadline), targets: calls.map((c) => c.target) };
}

/** Executed(bytes32 indexed messageId, uint256 callCount) */
export function decodeExecuted(log: Log) {
  if (log.topics[0] !== TOPICS.Executed) throw new Error("not Executed");
  return { messageId: log.topics[1]!, callCount: BigInt(log.data) };
}
