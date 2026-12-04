// ENSv2 names for the agent fleet (Sepolia). The tree:
//   flowvault.eth                    the app's parent name (its owner attaches FlowVault's UserRegistry once)
//   └─ <fleet>.flowvault.eth          one per owner, its own UserRegistry (the fleet subtree) and resolver
//      ├─ dca.<fleet>.flowvault.eth   one per agent: registered (spawn) and unregistered (prune) by the Arena
//      └─ momentum.<fleet>…
// Every agent name gets its OWN PermissionedResolver, so Enhanced Access Control can delegate record editing to the
// agent's key for that one name only: the agent may set text and data records on its resolver and nothing else.
// Records per agent: ENSIP-26 (agent-context, agent-endpoint[web|mcp]), ENSIP-25 (agent-registration pointing at its
// ERC-8004 entry on Hedera), ENSIP-28 (accounts[296] = its Hedera EVM address, with its own EIP-712 consent),
// ENSIP-31 (payment-preference: USDC on Hedera), its addresses, and FlowVault's live status and Arena score.
// FlowVault's operator key (the same secp256k1 key as the Hedera operator) pays Sepolia gas and holds the registrar
// role; nothing here is hard-coded per user: names, owners and records come from the fleet and its agents.
import { concat, createPublicClient, createWalletClient, encodeAbiParameters, encodeFunctionData, getContractAddress, http, keccak256, parseAbi, stringToBytes, toHex, zeroAddress, type Hex } from "viem";
import { sepolia } from "viem/chains";
import { labelhash, namehash, packetToBytes } from "viem/ens";
import { privateKeyToAccount } from "viem/accounts";
import { serverSetting } from "../server-setting.ts";

export const ENS = {
  ethRegistry: "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4",
  factory: "0xDa70306C98E97eCe36F997a21368e53298572991",
  userRegistryImpl: "0x9BD8a88719068D09ecee662f36C0E3856708366a",
  resolverImpl: "0x115eb53F0c60696633855F90b138178Fb40b2b2C",
  universalResolver: "0x24e1d8e068620b647ca097f961a61055f4f42d72",
} as const;
const HEDERA_EVM_CHAIN = 296;
const HEDERA_IDENTITY = "0x8004A818BFB912233c491871b3d84c89A494BD9e";
const HEDERA_USDC_EVM = "0x0000000000000000000000000000000000001549";

// Roles (contracts-v2): registry and resolver.
const R = {
  REGISTRAR: 1n << 0n, UNREGISTER: 1n << 12n, RENEW: 1n << 16n, SET_SUBREGISTRY: 1n << 20n, SET_RESOLVER: 1n << 24n,
  SET_ADDRESS: 1n << 0n, SET_TEXT: 1n << 4n, SET_DATA: 1n << 24n,
};
const ALL_ROLES = BigInt("0x1111111111111111111111111111111111111111111111111111111111111111");

const registryAbi = parseAbi([
  "function getState(uint256 anyId) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource))",
  "function getSubregistry(string label) view returns (address)",
  "function getResolver(string label) view returns (address)",
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
  "function unregister(uint256 anyId)",
  "function setSubregistry(uint256 anyId, address registry)",
  "function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)",
  "function initialize((address account, uint256 roleBitmap)[] grants)",
]);
const resolverAbi = parseAbi([
  "function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)",
  "function setText(bytes name, string key, string value)",
  "function setData(bytes name, string key, bytes value)",
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
  "function multicall(bytes[] calls) returns (bytes[])",
  "function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)",
]);
const factoryAbi = parseAbi(["function deployProxy(address implementation, uint256 salt, bytes data) returns (address)", "function proxyLogic() view returns (address)"]);

const dns = (name: string) => toHex(packetToBytes(name));
const rpc = async () => (await serverSetting("SEPOLIA_RPC_URL")) ?? "https://ethereum-sepolia-rpc.publicnode.com";
export const parentName = async () => ((await serverSetting("FLOWVAULT_ENS_PARENT")) ?? "flowvault.eth").toLowerCase();
export const ensAppUrl = (name: string) => `https://sepolia.app.ens.domains/${name}`;
export const sepoliaTx = (hash: string) => `https://sepolia.etherscan.io/tx/${hash}`;

async function clients(rawKey?: string) {
  const transport = http(await rpc());
  const pub = createPublicClient({ chain: sepolia, transport });
  const key = rawKey ?? (await serverSetting("HEDERA_OPERATOR_KEY"));
  if (!key) throw new Error("No operator key for ENS (HEDERA_OPERATOR_KEY).");
  const account = privateKeyToAccount(("0x" + key.trim().replace(/^0x/, "")) as Hex);
  return { pub, wallet: createWalletClient({ account, chain: sepolia, transport }), account };
}
export async function operatorAddress() { return (await clients()).account.address; }

/** Writes and waits; returns the tx hash. Throws with the hash on a revert so the failure is checkable. */
async function send(rawKey: string | undefined, to: Hex, data: Hex, gas?: bigint) {
  const { pub, wallet } = await clients(rawKey);
  const hash = await wallet.sendTransaction({ to, data, ...(gas ? { gas } : {}) });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (r.status !== "success") throw new Error(`Sepolia transaction reverted: ${hash}`);
  return { hash, receipt: r };
}

/** Where VerifiableFactory puts a proxy for (deployer, salt): CREATE2 of the minimal proxy, as ens-cli computes it. */
async function predictProxy(deployer: Hex, salt: bigint) {
  const { pub } = await clients();
  const logic = await pub.readContract({ address: ENS.factory, abi: factoryAbi, functionName: "proxyLogic" });
  const outerSalt = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [deployer, salt]));
  const bytecode = concat(["0x3d604d80600a3d3981f3363d3d373d3d3d363d73", logic, "0x5af43d82803e903d91602b57fd5bf3", outerSalt]);
  return getContractAddress({ bytecode, from: ENS.factory, opcode: "CREATE2", salt: outerSalt });
}

async function deployProxy(impl: Hex, salt: bigint, init: Hex) {
  const { pub, account } = await clients();
  // The factory's own answer is the truth for a new proxy; a simulation of an existing one reverts (CREATE2 clash),
  // and then the predicted address must already hold code.
  const sim = await pub.simulateContract({ account, address: ENS.factory, abi: factoryAbi, functionName: "deployProxy", args: [impl, salt, init] }).then((r) => r.result).catch(() => null);
  const address = sim ?? (await predictProxy(account.address, salt));
  const code = await pub.getCode({ address });
  if (code && code !== "0x") return { address, hash: null as string | null };
  if (!sim) throw new Error(`Can't deploy a proxy for salt ${salt} and nothing is at ${address}.`);
  const { hash } = await send(undefined, ENS.factory, encodeFunctionData({ abi: factoryAbi, functionName: "deployProxy", args: [impl, salt, init] }));
  return { address, hash: hash as string | null };
}

const saltFor = (kind: string, id: string) => BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "string" }], [keccak256(stringToBytes("FlowVault:" + kind)), id])));

// ---- Parent (one-time, by the name's owner) ---------------------------------------------------------------------

export interface ParentStatus {
  name: string;
  owner: string | null;
  expiry: number | null;
  tokenId: string | null;
  subregistry: string | null;
  operator: string;
  operatorIsRegistrar: boolean;
  operatorEth: string;
  /** Calldata the owner sends from their wallet to attach FlowVault's registry, when it isn't attached yet. */
  attachTx: { to: string; data: string } | null;
  ready: boolean;
}
export async function parentStatus(): Promise<ParentStatus> {
  const name = await parentName();
  const label = name.split(".")[0];
  const { pub, account } = await clients();
  const st = await pub.readContract({ address: ENS.ethRegistry, abi: registryAbi, functionName: "getState", args: [BigInt(labelhash(label))] });
  const sub = await pub.readContract({ address: ENS.ethRegistry, abi: registryAbi, functionName: "getSubregistry", args: [label] });
  const ours = await expectedRegistry("parent", name);
  const attached = sub.toLowerCase() === ours.toLowerCase();
  const deployed = (await pub.getCode({ address: ours })) ?? "0x";
  const isRegistrar = deployed !== "0x" ? await pub.readContract({ address: ours, abi: registryAbi, functionName: "hasRootRoles", args: [R.REGISTRAR, account.address] }) : false;
  return {
    name,
    owner: st.status === 2 ? st.latestOwner : null,
    expiry: st.status === 2 ? Number(st.expiry) : null,
    tokenId: st.status === 2 ? st.tokenId.toString() : null,
    subregistry: sub === zeroAddress ? null : sub,
    operator: account.address,
    operatorIsRegistrar: isRegistrar,
    operatorEth: (await pub.getBalance({ address: account.address })).toString(),
    attachTx: !attached && st.status === 2 && deployed !== "0x" ? { to: ENS.ethRegistry, data: encodeFunctionData({ abi: registryAbi, functionName: "setSubregistry", args: [st.tokenId, ours] }) } : null,
    ready: attached && isRegistrar,
  };
}

/** The UserRegistry address FlowVault deploys for a name (deterministic). */
async function expectedRegistry(kind: string, name: string) {
  return predictProxy(await operatorAddress(), saltFor(kind, name));
}
async function parentOwner(): Promise<Hex> {
  const name = await parentName();
  const { pub } = await clients();
  const st = await pub.readContract({ address: ENS.ethRegistry, abi: registryAbi, functionName: "getState", args: [BigInt(labelhash(name.split(".")[0]))] });
  return st.latestOwner;
}
/** The name's owner keeps every role (and can revoke FlowVault's); the operator may register, unregister and renew. */
async function registryInit(owner: Hex) {
  const op = await operatorAddress();
  return encodeFunctionData({ abi: registryAbi, functionName: "initialize", args: [[{ account: owner, roleBitmap: ALL_ROLES }, { account: op, roleBitmap: R.REGISTRAR | R.UNREGISTER | R.RENEW | R.SET_RESOLVER | R.SET_SUBREGISTRY }]] });
}

/** Step 1 (operator pays): deploy the parent's UserRegistry. Step 2 is the owner's: send `attachTx` from their wallet. */
export async function deployParentRegistry() {
  const name = await parentName();
  return deployProxy(ENS.userRegistryImpl, saltFor("parent", name), await registryInit(await parentOwner()));
}

// ---- Fleets and agents ------------------------------------------------------------------------------------------

async function parentRegistry() {
  const s = await parentStatus();
  if (!s.ready) throw new Error(`${s.name} isn't set up for agent names yet (attach FlowVault's registry first).`);
  return s.subregistry as Hex;
}

const textCall = (name: string, key: string, value: string) => encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dns(name), key, value] });
const dataCall = (name: string, key: string, value: Hex) => encodeFunctionData({ abi: resolverAbi, functionName: "setData", args: [dns(name), key, value] });
const addrCall = (name: string, coinType: bigint, addr: Hex) => encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [dns(name), coinType, addr] });

/** <fleet>.flowvault.eth: its own registry (the fleet subtree) and a resolver for the fleet's own records. */
export async function ensureFleetName(fleetLabel: string, ownerEvm: Hex | null, records: Record<string, string>) {
  const parent = await parentName();
  const name = `${fleetLabel}.${parent}`;
  const reg = await parentRegistry();
  const { pub } = await clients();
  const existing = await pub.readContract({ address: reg, abi: registryAbi, functionName: "getSubregistry", args: [fleetLabel] });
  if (existing !== zeroAddress) return { name, registry: existing, created: false, txs: [] as string[] };
  const op = await operatorAddress();
  const fleetReg = await deployProxy(ENS.userRegistryImpl, saltFor("fleet", name), await registryInit(op));
  const resolver = await deployProxy(ENS.resolverImpl, saltFor("fleet-resolver", name), encodeFunctionData({
    abi: resolverAbi, functionName: "initialize",
    args: [[{ account: op, roleBitmap: ALL_ROLES }], Object.entries(records).map(([k, v]) => textCall(name, k, v))],
  }));
  const expiry = BigInt((await parentStatus()).expiry ?? Math.floor(Date.now() / 1000) + 365 * 86400);
  const { hash } = await send(undefined, reg, encodeFunctionData({ abi: registryAbi, functionName: "register", args: [fleetLabel, ownerEvm ?? op, fleetReg.address, resolver.address, 0n, expiry] }));
  return { name, registry: fleetReg.address, created: true, txs: [fleetReg.hash, resolver.hash, hash].filter(Boolean) as string[] };
}

export interface AgentNameInput {
  fleetLabel: string;
  label: string;
  agentEvm: Hex;
  agentKey: string;
  hederaAccount: string;
  hcsTopic: string;
  erc8004Id: string | null;
  context: string;
  web: string | null;
  mcp: string | null;
  strategy: string;
  parent: string | null;
}

/** ERC-7930 interoperable address for an EVM chain (chainType 0x0000). */
export function erc7930(chainId: number, address: Hex | null) {
  let ref = chainId.toString(16);
  if (ref.length % 2) ref = "0" + ref;
  const a = address ? address.replace(/^0x/, "").toLowerCase() : "";
  return ("0x" + "0001" + "0000" + (ref.length / 2).toString(16).padStart(2, "0") + ref + (a.length / 2).toString(16).padStart(2, "0") + a) as Hex;
}

/** ENSIP-28 consent: the agent's key signs that this name may list its Hedera EVM account. */
async function accountConsent(node: Hex, agentKey: string, agentEvm: Hex, expiresAt: bigint) {
  const account = privateKeyToAccount(("0x" + agentKey.replace(/^0x/, "")) as Hex);
  const signature = await account.signTypedData({
    domain: { name: "ENS Name Owned Accounts", version: "1", chainId: sepolia.id },
    types: { Consent: [{ name: "node", type: "bytes32" }, { name: "accountChainId", type: "uint256" }, { name: "account", type: "address" }, { name: "expiresAt", type: "uint256" }] },
    primaryType: "Consent",
    message: { node, accountChainId: BigInt(HEDERA_EVM_CHAIN), account: agentEvm, expiresAt },
  });
  return encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [expiresAt, signature]);
}

/** <label>.<fleet>.flowvault.eth: its own resolver (records set at deploy; the agent's key may edit its text/data),
 * registered in the fleet's registry with the agent's address as owner. Also funds the agent's Sepolia gas. */
export async function createAgentName(i: AgentNameInput) {
  const parent = await parentName();
  const fleetName = `${i.fleetLabel}.${parent}`;
  const name = `${i.label}.${fleetName}`;
  const { pub } = await clients();
  const fleetReg = await pub.readContract({ address: await parentRegistry(), abi: registryAbi, functionName: "getSubregistry", args: [i.fleetLabel] });
  if (fleetReg === zeroAddress) throw new Error(`Fleet name ${fleetName} doesn't exist yet.`);
  const op = await operatorAddress();
  const node = namehash(name);
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 365 * 86400);
  const texts: Record<string, string> = {
    "agent-context": i.context,
    description: i.context,
    "flowvault.strategy": i.strategy,
    "flowvault.status": "active",
    "flowvault.score": "not enough data",
    "hedera.account": i.hederaAccount,
    "hedera.hcs-topic": i.hcsTopic,
    ...(i.parent ? { "flowvault.parent": i.parent } : {}),
    ...(i.web ? { "agent-endpoint[web]": i.web, url: i.web } : {}),
    ...(i.mcp ? { "agent-endpoint[mcp]": i.mcp } : {}),
    ...(i.erc8004Id ? { [`agent-registration[${erc7930(HEDERA_EVM_CHAIN, HEDERA_IDENTITY)}][${i.erc8004Id}]`]: "1" } : {}),
  };
  const calls: Hex[] = [
    ...Object.entries(texts).map(([k, v]) => textCall(name, k, v)),
    addrCall(name, 60n, i.agentEvm),
    addrCall(name, 0x80000000n | BigInt(HEDERA_EVM_CHAIN), i.agentEvm), // ENSIP-11 coin type for Hedera EVM (296)
    dataCall(name, `accounts[${HEDERA_EVM_CHAIN}]`, encodeAbiParameters([{ type: "address" }], [i.agentEvm])),
    dataCall(name, `accounts[${HEDERA_EVM_CHAIN}][${i.agentEvm.toLowerCase()}]`, await accountConsent(node, i.agentKey, i.agentEvm, expiresAt)),
    dataCall(name, "payment-preference", erc7930(HEDERA_EVM_CHAIN, HEDERA_USDC_EVM)),
  ];
  const resolver = await deployProxy(ENS.resolverImpl, saltFor("agent-resolver", name + ":" + i.agentEvm), encodeFunctionData({
    abi: resolverAbi, functionName: "initialize",
    // Operator: all roles (FlowVault keeps the record honest on prune). Agent: text and data on THIS resolver only.
    args: [[{ account: op, roleBitmap: ALL_ROLES }, { account: i.agentEvm, roleBitmap: R.SET_TEXT | R.SET_DATA }], calls],
  }));
  const expiry = BigInt((await parentStatus()).expiry ?? Number(expiresAt));
  const reg = await send(undefined, fleetReg, encodeFunctionData({ abi: registryAbi, functionName: "register", args: [i.label, i.agentEvm, zeroAddress, resolver.address, 0n, expiry] }));
  // A little Sepolia ETH so the agent can update its own records (status, score) with its own key.
  const { wallet } = await clients();
  const gas = await wallet.sendTransaction({ to: i.agentEvm, value: 2_000_000_000_000_000n }).catch(() => null);
  return { name, resolver: resolver.address, txs: [resolver.hash, reg.hash, gas].filter(Boolean) as string[] };
}

/** The agent itself updates its live records, signing with its own key (EAC: text on its own resolver only). */
export async function agentSetTexts(agentKey: string, resolver: Hex, name: string, texts: Record<string, string>) {
  const calls = Object.entries(texts).map(([k, v]) => textCall(name, k, v));
  const { hash } = await send(agentKey, resolver, encodeFunctionData({ abi: resolverAbi, functionName: "multicall", args: [calls] }));
  return hash;
}

/** Prune: FlowVault marks the record and removes the name from the fleet's registry. */
export async function pruneAgentName(fleetLabel: string, label: string, resolver: Hex, reason: string) {
  const parent = await parentName();
  const name = `${label}.${fleetLabel}.${parent}`;
  const txs: string[] = [];
  txs.push((await send(undefined, resolver, encodeFunctionData({ abi: resolverAbi, functionName: "multicall", args: [[textCall(name, "flowvault.status", `pruned: ${reason}`)]] }))).hash);
  const { pub } = await clients();
  const fleetReg = await pub.readContract({ address: await parentRegistry(), abi: registryAbi, functionName: "getSubregistry", args: [fleetLabel] });
  txs.push((await send(undefined, fleetReg, encodeFunctionData({ abi: registryAbi, functionName: "unregister", args: [BigInt(labelhash(label))] }))).hash);
  return { name, txs };
}

/** Reads a text record through the ENSv2 Universal Resolver: what any ENS client would see. */
export async function readText(name: string, key: string) {
  const { pub } = await clients();
  return pub.getEnsText({ name, key, universalResolverAddress: ENS.universalResolver }).catch(() => null);
}

/** Operator sends Sepolia ETH (gas for an agent that trades on Uniswap or edits its own records). */
export async function fundSepolia(to: Hex, wei: bigint) {
  const { pub, wallet } = await clients();
  const hash = await wallet.sendTransaction({ to, value: wei });
  await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  return hash;
}
