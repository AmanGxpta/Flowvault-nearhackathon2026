// On-chain agent identity (ERC-8004) on Hedera testnet. Each agent registers ITSELF in the ERC-8004 Identity Registry
// deployed on Hedera (0x8004A818…, "AgentIdentity" v2.0.0), signing with its own key through Hedera's JSON-RPC relay
// and paying the gas in HBAR from its own account. The registration file is a data: URI, so it can't change or
// disappear: name, ENS name, Hedera account, HCS decision topic and the FlowVault agent page.
import { createPublicClient, createWalletClient, decodeEventLog, defineChain, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const HEDERA_EVM = defineChain({
  id: 296,
  name: "Hedera Testnet",
  nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet.hashio.io/api"] } },
  blockExplorers: { default: { name: "HashScan", url: "https://hashscan.io/testnet" } },
});
export const IDENTITY_REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e" as const;
export const REPUTATION_REGISTRY = "0x8004B663056A597Dffe9eCcC1965A193B7388713" as const;
export const AGENT_REGISTRY_ID = `eip155:296:${IDENTITY_REGISTRY}`;

const identityAbi = parseAbi([
  "function register(string agentURI) returns (uint256 agentId)",
  "function setAgentURI(uint256 agentId, string newURI)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
]);

export interface AgentCard {
  label: string;
  description: string;
  ens: string | null;
  hederaAccount: string;
  hcsTopic: string;
  web: string | null;
  agentId?: string | null;
}

/** The ERC-8004 registration file (registration-v1), as a data: URI. */
export function registrationURI(c: AgentCard) {
  const file = {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: c.ens ?? `flowvault-${c.label}`,
    description: c.description,
    image: "",
    services: [
      ...(c.web ? [{ name: "web", endpoint: c.web }] : []),
      ...(c.ens ? [{ name: "ENS", endpoint: c.ens }] : []),
      { name: "hedera-account", endpoint: `hedera:testnet:${c.hederaAccount}` },
      { name: "hcs-decision-log", endpoint: `hedera:testnet:${c.hcsTopic}` },
    ],
    x402Support: false,
    active: true,
    registrations: c.agentId ? [{ agentId: Number(c.agentId), agentRegistry: AGENT_REGISTRY_ID }] : [],
    supportedTrust: ["reputation"],
  };
  const b64 = typeof btoa === "function" ? btoa(unescape(encodeURIComponent(JSON.stringify(file)))) : Buffer.from(JSON.stringify(file)).toString("base64");
  return `data:application/json;base64,${b64}`;
}

const pub = () => createPublicClient({ chain: HEDERA_EVM, transport: http() });
function wallet(rawKey: string) {
  const account = privateKeyToAccount(("0x" + rawKey.replace(/^0x/, "")) as Hex);
  return createWalletClient({ account, chain: HEDERA_EVM, transport: http() });
}

/** The registration file as served at a URL (what the registry stores: a short URI keeps the gas low). */
export function registrationFile(c: AgentCard) {
  return JSON.parse(decodeURIComponent(escape(atob(registrationURI(c).split(",")[1]))));
}

/** The agent registers itself with `uri` (its card URL); returns its ERC-8004 agentId and the transaction hash.
 * Gas is estimated by the relay: Hedera charges at least 80% of the limit even on a revert, so no padded limits. */
export async function registerAgent(rawKey: string, uri: string) {
  const w = wallet(rawKey);
  const hash = await w.writeContract({ address: IDENTITY_REGISTRY, abi: identityAbi, functionName: "register", args: [uri] });
  const receipt = await pub().waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (receipt.status !== "success") throw new Error(`ERC-8004 registration reverted (${hash}).`);
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== IDENTITY_REGISTRY.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: identityAbi, data: log.data, topics: log.topics });
      if (ev.eventName === "Registered") return { agentId: ev.args.agentId.toString(), txHash: hash };
    } catch { /* another event */ }
  }
  throw new Error(`Registered, but no agentId in the receipt (${hash}).`);
}

/** Points the registry at a new URI (only needed if the card URL changes: the card itself is served live). */
export async function updateAgentURI(rawKey: string, agentId: string, uri: string) {
  const w = wallet(rawKey);
  const hash = await w.writeContract({ address: IDENTITY_REGISTRY, abi: identityAbi, functionName: "setAgentURI", args: [BigInt(agentId), uri] });
  await pub().waitForTransactionReceipt({ hash, timeout: 60_000 });
  return hash;
}

export const identityTxUrl = (hash: string) => `https://hashscan.io/testnet/transaction/${hash}`;
