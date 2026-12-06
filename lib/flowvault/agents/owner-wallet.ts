"use client";
// The owner's wallet for the agent fleet: MetaMask (or any EIP-1193 wallet) on Hedera testnet (chain 296, through
// Hedera's JSON-RPC relay). The owner signs in with personal_sign, grants each agent an allowance with the token's
// ERC-20 approve(), and approves a large move by sending exactly that amount. FlowVault never holds this key.

export const HEDERA_TESTNET = {
  chainId: "0x128",
  chainName: "Hedera Testnet",
  nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: ["https://testnet.hashio.io/api"],
  blockExplorerUrls: ["https://hashscan.io/testnet"],
};
const GAS = "0xF4240"; // 1,000,000: HTS token calls through the relay need more than a plain ERC-20

type Provider = { request(a: { method: string; params?: unknown[] }): Promise<any> };
let chosen: Provider | null = null;
let chosenId: string | null = null;
/** Use one specific wallet (from the header's connected wallets) for sign-in and every later approval. */
export function selectWallet(id: string, p: Provider) { chosen = p; chosenId = id; }
export const chosenWalletId = () => chosenId ?? "io.metamask";
/** MetaMask, found by its EIP-6963 id (io.metamask). window.ethereum is NOT trusted: another extension (e.g. Noir
 * Wallet) may own it, and every request would go to that wallet instead. */
export async function provider(): Promise<Provider | null> {
  if (chosen) return chosen;
  if (typeof window === "undefined") return null;
  const found: { info: { rdns?: string; name?: string }; provider: Provider }[] = [];
  const on = (e: Event) => found.push((e as CustomEvent).detail);
  window.addEventListener("eip6963:announceProvider", on);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  await new Promise((ok) => setTimeout(ok, 400));
  window.removeEventListener("eip6963:announceProvider", on);
  const mm = found.find((d) => d.info?.rdns === "io.metamask") ?? found.find((d) => /metamask/i.test(d.info?.name ?? ""));
  const injected = (window as any).ethereum;
  chosen = mm?.provider ?? (injected?.isMetaMask ? injected : null) ?? found[0]?.provider ?? null;
  return chosen;
}

/** MetaMask grants a site its accounts per chain, so accounts are asked for AFTER switching chains; if the wallet
 * still says this account/method isn't authorized (EIP-1193 4100), ask for the eth_accounts permission explicitly. */
async function authorized(p: Provider, want?: string): Promise<string[]> {
  let list: string[] = ((await p.request({ method: "eth_requestAccounts" })) as string[]).map((a) => a.toLowerCase());
  if (!list.length || (want && !list.includes(want.toLowerCase()))) {
    await p.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] });
    list = ((await p.request({ method: "eth_accounts" })) as string[]).map((a) => a.toLowerCase());
  }
  if (want && !list.includes(want.toLowerCase())) throw new Error(`Select ${want} in MetaMask for this site, then try again.`);
  return list;
}
const unauthorized = (e: unknown) => (e as { code?: number }).code === 4100 || /not been authorized/i.test(String((e as Error)?.message ?? e));

export async function connect(): Promise<string> {
  const p = await provider();
  if (!p) throw new Error("MetaMask wasn't found in this browser. Install it to manage agents.");
  await p.request({ method: "eth_requestAccounts" });
  await toHedera(p);
  const [address] = await authorized(p);
  return address;
}

async function toHedera(p: Provider) {
  const current: string = await p.request({ method: "eth_chainId" });
  if (BigInt(current) === 296n) return;
  try {
    await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: HEDERA_TESTNET.chainId }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw e;
    await p.request({ method: "wallet_addEthereumChain", params: [HEDERA_TESTNET] });
  }
}

export async function signMessage(address: string, message: string): Promise<string> {
  const p = (await provider())!;
  const hex = "0x" + Array.from(new TextEncoder().encode(message), (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    return await p.request({ method: "personal_sign", params: [hex, address] });
  } catch (e) {
    if (!unauthorized(e)) throw e;
    await authorized(p, address);
    return p.request({ method: "personal_sign", params: [hex, address] });
  }
}

/** Long-zero EVM address of an HTS token (0.0.5449 → 0x…1549). */
export const tokenAddress = (id: string) => "0x" + BigInt(id.split(".")[2]).toString(16).padStart(40, "0");
const word = (x: string | bigint) => (typeof x === "bigint" ? x.toString(16) : x.replace(/^0x/, "").toLowerCase()).padStart(64, "0");

async function send(from: string, to: string, data: string): Promise<string> {
  const p = (await provider())!;
  await toHedera(p);
  await authorized(p, from);
  const hash: string = await p.request({ method: "eth_sendTransaction", params: [{ from, to, data, value: "0x0", gas: GAS }] });
  for (let i = 0; i < 60; i++) {
    const r = await p.request({ method: "eth_getTransactionReceipt", params: [hash] }).catch(() => null);
    if (r?.status) {
      if (r.status !== "0x1") throw new Error("The transaction failed on Hedera. Nothing moved.");
      return hash;
    }
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  throw new Error("The transaction hasn't confirmed yet. Refresh in a moment.");
}

/** approve(agent, amount): the agent may pull up to `amount` of the token from you, one trade at a time. */
export const approve = (from: string, token: string, spender: string, amount: bigint) => send(from, tokenAddress(token), "0x095ea7b3" + word(spender) + word(amount));
/** transfer(agent, amount): approves one large move by sending exactly its amount. */
export const transfer = (from: string, token: string, to: string, amount: bigint) => send(from, tokenAddress(token), "0xa9059cbb" + word(to) + word(amount));

const SEPOLIA = { chainId: "0xaa36a7", chainName: "Sepolia", nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["https://ethereum-sepolia-rpc.publicnode.com"], blockExplorerUrls: ["https://sepolia.etherscan.io"] };
/** A transaction on Sepolia (ENS): switches the wallet there first, waits for the receipt. */
export async function sendSepolia(from: string, to: string, data: string, valueWei = 0n): Promise<string> {
  const p = await provider();
  if (!p) throw new Error("MetaMask wasn't found in this browser.");
  const current: string = await p.request({ method: "eth_chainId" });
  if (BigInt(current) !== 11155111n) {
    try { await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: SEPOLIA.chainId }] }); }
    catch (e) { if ((e as { code?: number }).code !== 4902) throw e; await p.request({ method: "wallet_addEthereumChain", params: [SEPOLIA] }); }
  }
  await authorized(p, from);
  const hash: string = await p.request({ method: "eth_sendTransaction", params: [{ from, to, data, value: "0x" + valueWei.toString(16) }] });
  for (let i = 0; i < 90; i++) {
    const r = await p.request({ method: "eth_getTransactionReceipt", params: [hash] }).catch(() => null);
    if (r?.status) { if (r.status !== "0x1") throw new Error("The Sepolia transaction failed."); return hash; }
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  throw new Error("The Sepolia transaction hasn't confirmed yet. Refresh in a moment.");
}
export async function accounts(): Promise<string[]> {
  const p = await provider();
  if (!p) return [];
  return authorized(p);
}
