// Uniswap venue for agents (Trading API, Ethereum Sepolia). The same agent key that holds its Hedera account is an
// ordinary Ethereum key, so an agent can also trade on Uniswap: its decision still goes to the fleet's HCS topic first.
//   1. pull:   transferFrom(owner → agent) within the owner's ERC-20 allowance (the token refuses anything above it)
//   2. permit: /check_approval → a one-time Permit2 approval by the agent
//   3. quote:  /quote (CLASSIC routing) → the agent signs the Permit2 typed data
//   4. swap:   /swap → the agent sends the Universal Router transaction
//   5. pay:    the agent sends the ETH it received to the owner (keeping nothing but its gas)
// Also used as a price source: a mainnet quote of 1 ETH → USDC through the same API cross-checks the agent's candles.
import { createPublicClient, createWalletClient, decodeEventLog, http, parseAbi, type Hex } from "viem";
import { mainnet, sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { serverSetting } from "../server-setting.ts";

export const UNISWAP_API = "https://trade-api.gateway.uniswap.org/v1";
export const SEPOLIA_USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as const;
export const NATIVE = "0x0000000000000000000000000000000000000000" as const;
const MAINNET_USDC = "0xA0b86991c6218b36c1D19D4a2e9Eb0cE3606eB48";
const erc20 = parseAbi([
  "function transferFrom(address from, address to, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

async function key() {
  const k = await serverSetting("UNISWAP_API_KEY");
  if (!k) throw new Error("UNISWAP_API_KEY isn't set: the Uniswap venue is off.");
  return k;
}
export async function uniswap<T = any>(path: string, body: unknown): Promise<T> {
  const r = await fetch(UNISWAP_API + path, { method: "POST", headers: { "content-type": "application/json", "x-api-key": await key(), "x-universal-router-version": "2.0" }, body: JSON.stringify(body) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Uniswap ${path} ${r.status}: ${j.detail ?? j.errorCode ?? "error"}`);
  return j as T;
}

const rpc = async () => (await serverSetting("SEPOLIA_RPC_URL")) ?? "https://ethereum-sepolia-rpc.publicnode.com";
async function clients(rawKey: string) {
  const transport = http(await rpc());
  const account = privateKeyToAccount(("0x" + rawKey.replace(/^0x/, "")) as Hex);
  return { pub: createPublicClient({ chain: sepolia, transport }), wallet: createWalletClient({ account, chain: sepolia, transport }), account };
}
export const sepoliaTxUrl = (h: string) => `https://sepolia.etherscan.io/tx/${h}`;

export async function allowance(owner: Hex, spender: Hex, token: Hex = SEPOLIA_USDC) {
  const pub = createPublicClient({ chain: sepolia, transport: http(await rpc()) });
  return pub.readContract({ address: token, abi: erc20, functionName: "allowance", args: [owner, spender] });
}
export async function balance(owner: Hex, token: Hex = SEPOLIA_USDC) {
  const pub = createPublicClient({ chain: sepolia, transport: http(await rpc()) });
  return token === NATIVE ? pub.getBalance({ address: owner }) : pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [owner] });
}

/** Quote for `amount` of `tokenIn`, with its price impact in basis points (what the agent's slippage rule checks). */
export async function quote(swapper: Hex, tokenIn: Hex, tokenOut: Hex, amount: bigint, slippagePct: number, chainId = sepolia.id) {
  const q = await uniswap("/quote", { type: "EXACT_INPUT", amount: amount.toString(), tokenInChainId: chainId, tokenOutChainId: chainId, tokenIn, tokenOut, swapper, slippageTolerance: slippagePct, routingPreference: "BEST_PRICE", protocols: ["V2", "V3", "V4"] });
  if (q.routing !== "CLASSIC" && q.routing !== "WRAP" && q.routing !== "UNWRAP") throw new Error(`Uniswap offered ${q.routing} routing; agents only use classic pools.`);
  const impact = Number(q.quote?.priceImpact ?? 0);
  return { raw: q, amountOut: BigInt(q.quote.output.amount), impactBps: Math.round(impact * 100), minOut: BigInt(q.quote.aggregatedOutputs?.[0]?.minAmount ?? q.quote.output.amount) };
}

/** Uniswap as a second price source: 1 ETH → USDC on Ethereum mainnet. */
export async function ethUsd(): Promise<number | null> {
  try {
    const q = await uniswap("/quote", { type: "EXACT_INPUT", amount: "1000000000000000000", tokenInChainId: mainnet.id, tokenOutChainId: mainnet.id, tokenIn: NATIVE, tokenOut: MAINNET_USDC, swapper: "0x0000000000000000000000000000000000000001", slippageTolerance: 0.5 });
    return Number(q.quote.output.amount) / 1e6;
  } catch {
    return null;
  }
}

export type Sent = { status: "SUCCESS" | string; txHash: string | null; amount?: bigint };

/** The agent pulls `amount` from the owner with the owner's allowance. A pull above it reverts: refused on-chain. */
export async function pull(agentKey: string, owner: Hex, amount: bigint, token: Hex = SEPOLIA_USDC): Promise<Sent> {
  const { pub, wallet, account } = await clients(agentKey);
  // A fixed gas limit skips estimation, so a pull above the allowance is still SENT and reverts on-chain: the
  // refusal is a public transaction, not just a simulation (Sepolia gas is negligible).
  const hash = await wallet.writeContract({ address: token, abi: erc20, functionName: "transferFrom", args: [owner, account.address, amount], gas: 250_000n }); // Circle USDC needs ~119k
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  return { status: r.status === "success" ? "SUCCESS" : "REFUSED_BY_TOKEN", txHash: hash };
}

/** Swap exactly `amount` of `tokenIn` for `tokenOut` through the Trading API, then pay the output to `payTo`. */
export async function swapAndPay(agentKey: string, tokenIn: Hex, tokenOut: Hex, amount: bigint, slippagePct: number, payTo: Hex) {
  const { pub, wallet, account } = await clients(agentKey);
  const txs: string[] = [];
  const appr = await uniswap("/check_approval", { walletAddress: account.address, token: tokenIn, amount: amount.toString(), chainId: sepolia.id });
  if (appr.approval) {
    const h = await wallet.sendTransaction({ to: appr.approval.to, data: appr.approval.data, value: BigInt(appr.approval.value ?? 0) });
    await pub.waitForTransactionReceipt({ hash: h, timeout: 120_000 });
    txs.push(h);
  }
  const q = await quote(account.address, tokenIn, tokenOut, amount, slippagePct);
  let signature: Hex | undefined;
  if (q.raw.permitData) {
    const pd = q.raw.permitData;
    signature = await account.signTypedData({ domain: pd.domain, types: pd.types, primaryType: Object.keys(pd.types).find((t) => t !== "EIP712Domain")!, message: pd.values });
  }
  const s = await uniswap("/swap", { quote: q.raw.quote, ...(signature ? { signature, permitData: q.raw.permitData } : {}) });
  const tx = s.swap;
  const before = tokenOut === NATIVE ? await pub.getBalance({ address: account.address }) : 0n;
  const h = await wallet.sendTransaction({ to: tx.to, data: tx.data, value: BigInt(tx.value ?? 0), ...(tx.gasLimit ? { gas: BigInt(tx.gasLimit) } : {}) });
  const r = await pub.waitForTransactionReceipt({ hash: h, timeout: 180_000 });
  txs.push(h);
  if (r.status !== "success") return { status: "SWAP_REVERTED", txs, amountOut: null as bigint | null };
  let out: bigint;
  if (tokenOut === NATIVE) {
    const after = await pub.getBalance({ address: account.address });
    out = after - before + r.gasUsed * r.effectiveGasPrice; // what the swap delivered, before this tx's gas
  } else {
    out = 0n;
    for (const l of r.logs) {
      if (l.address.toLowerCase() !== tokenOut.toLowerCase()) continue;
      try { const ev = decodeEventLog({ abi: erc20, data: l.data, topics: l.topics }); if (ev.eventName === "Transfer" && ev.args.to.toLowerCase() === account.address.toLowerCase()) out += ev.args.value; } catch { /* other event */ }
    }
  }
  if (out > 0n && tokenOut === NATIVE) {
    const pay = await wallet.sendTransaction({ to: payTo, value: out });
    await pub.waitForTransactionReceipt({ hash: pay, timeout: 120_000 });
    txs.push(pay);
  }
  return { status: "SUCCESS", txs, amountOut: out };
}

/** Consensus-comparable time of a Sepolia transaction ("seconds.000000000"), for Verify's decision-first check. */
export async function sepoliaTxTime(hash: string): Promise<string | null> {
  try {
    const pub = createPublicClient({ chain: sepolia, transport: http(await rpc()) });
    const r = await pub.getTransactionReceipt({ hash: hash as Hex });
    const b = await pub.getBlock({ blockNumber: r.blockNumber });
    return `${b.timestamp}.000000000`;
  } catch {
    return null;
  }
}
