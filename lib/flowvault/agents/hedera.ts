// Hedera adapter for the agent fleet (testnet). Everything an agent does on Hedera goes through here:
//   - HCS: one topic per owner; every decision is submitted BEFORE the trade, every outcome after it.
//   - Accounts: each agent gets its own ECDSA account. Its key is sealed (AES-GCM, see perps-keys.ts) and only
//     opened to sign that agent's own transactions.
//   - Allowances (HIP-336): the owner approves the agent's account for a capped amount of the spend token. The agent
//     pulls one trade's amount with an approved transfer; above the allowance, the network refuses the pull.
//   - SaucerSwap V1: the agent swaps what it pulled and the router sends the output straight to the owner.
//   - Scheduled transactions: a large pull becomes a schedule that executes only once the owner signs it.
// Reads (balances, allowances, quotes, topic messages) use the public mirror node and cost nothing.
import {
  AccountAllowanceApproveTransaction,
  AccountCreateTransaction,
  AccountId,
  Client,
  ContractExecuteTransaction,
  ContractFunctionParameters,
  Hbar,
  PrivateKey,
  ScheduleCreateTransaction,
  Status,
  Timestamp,
  TokenAssociateTransaction,
  TopicCreateTransaction,
  TopicId,
  TopicMessageSubmitTransaction,
  TransactionId,
  TransferTransaction,
  type TransactionReceipt,
} from "@hiero-ledger/sdk";
import { keccak_256 } from "@noble/hashes/sha3";
import { aesKey } from "../perps-keys.ts";
import { serverSetting } from "../server-setting.ts";
import { canonical, type AgentRecord } from "./core.ts";

export const NETWORK = "testnet" as const;
export const MIRROR = "https://testnet.mirrornode.hedera.com";
export const HASHSCAN = "https://hashscan.io/testnet";
export const SAUCER_V1_ROUTER = "0.0.19264";
export const WHBAR = "0.0.15058";
export const TESTNET_USDC = "0.0.5449";
const SWAP_GAS = 1_200_000;

// ---- Ids and addresses ------------------------------------------------------------------------------------------

export const isEntityId = (s: string) => /^0\.0\.\d{1,12}$/.test(s);
/** Long-zero EVM address of a Hedera entity (works for accounts, tokens and contracts). */
export function longZero(id: string) {
  if (!isEntityId(id)) throw new Error(`Not a Hedera id: ${id}`);
  return "0x" + BigInt(id.split(".")[2]).toString(16).padStart(40, "0");
}
export const txUrl = (txId: string) => `${HASHSCAN}/transaction/${encodeURIComponent(txId)}`;
export const topicUrl = (topic: string) => `${HASHSCAN}/topic/${topic}`;
export const accountUrl = (id: string) => `${HASHSCAN}/account/${id}`;
/** "0.0.5@1712345678.000000001" → mirror form "0.0.5-1712345678-000000001". */
export function mirrorTxId(txId: string) {
  const [acct, ts] = txId.split("@");
  return `${acct}-${ts.replace(".", "-")}`;
}

// ---- Mirror node reads ------------------------------------------------------------------------------------------

export async function mirror<T = any>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(MIRROR + path, { ...init, headers: { accept: "application/json", ...(init?.headers ?? {}) } });
  if (!r.ok) throw new Error(`Mirror node ${r.status} on ${path.split("?")[0]}`);
  return (await r.json()) as T;
}

export async function hbarBalance(account: string): Promise<bigint> {
  const a = await mirror(`/api/v1/accounts/${account}`);
  return BigInt(a.balance?.balance ?? 0);
}
export async function tokenBalance(account: string, token: string): Promise<bigint | null> {
  const r = await mirror(`/api/v1/accounts/${account}/tokens?token.id=${token}`);
  const row = r.tokens?.[0];
  return row ? BigInt(row.balance) : null; // null: not associated
}
/** What `spender` may still pull from `owner` for `token` (the network's own number), or 0 if none. */
export async function tokenAllowance(owner: string, spender: string, token: string): Promise<bigint> {
  const r = await mirror(`/api/v1/accounts/${owner}/allowances/tokens?spender.id=${spender}&token.id=${token}`);
  const row = r.allowances?.find((a: any) => a.spender === spender && a.token_id === token);
  return row ? BigInt(row.amount) : 0n;
}
/**
 * The address a contract must use to pay `account`. An account with an ECDSA alias is only reachable by its alias
 * address: the token precompile rejects its long-zero form (INVALID_ALIAS_KEY), so read it from the mirror node.
 */
export async function evmAddressOf(account: string): Promise<string> {
  const a = await mirror(`/api/v1/accounts/${account}`);
  return (a.evm_address as string | null) ?? longZero(account);
}
export async function accountInfo(account: string) {
  const a = await mirror(`/api/v1/accounts/${account}`);
  return { id: a.account as string, evm: a.evm_address as string | null, keyType: a.key?._type as string | undefined, memo: a.memo as string };
}

/** Free eth_call through the mirror node. */
async function ethCall(contract: string, data: string): Promise<string> {
  const r = await mirror<{ result: string }>("/api/v1/contracts/call", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ data, to: longZero(contract), estimate: false, block: "latest" }),
  });
  return r.result;
}
const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const selector = (sig: string) => Buffer.from(keccak_256(sig)).subarray(0, 4).toString("hex");

/** SaucerSwap V1 getAmountsOut along `path` (HTS ids; HBAR legs use WHBAR). */
export async function quoteV1(amountIn: bigint, path: string[]): Promise<bigint[]> {
  const data = "0x" + selector("getAmountsOut(uint256,address[])") + word(amountIn) + word(64) + word(path.length) + path.map((t) => word(BigInt(t.split(".")[2]))).join("");
  const out = (await ethCall(SAUCER_V1_ROUTER, data)).slice(2);
  const n = Number(BigInt("0x" + out.slice(64, 128)));
  return Array.from({ length: n }, (_, i) => BigInt("0x" + out.slice(128 + i * 64, 192 + i * 64)));
}
/**
 * Quote for `amountIn` and its price impact: how much worse the average price is than a tiny trade's. This is what
 * the agent's slippage rule checks, and `minOut` (quote less the agent's slippage limit) is what the router enforces.
 */
export async function quoteWithImpact(amountIn: bigint, path: string[], maxSlippageBps: number) {
  const probe = amountIn / 1000n > 0n ? amountIn / 1000n : 1n;
  const [big, small] = await Promise.all([quoteV1(amountIn, path), quoteV1(probe, path)]);
  const out = big[big.length - 1], outSmall = small[small.length - 1];
  const ideal = (outSmall * amountIn) / probe;
  const impactBps = ideal > 0n ? Number(((ideal - out) * 10_000n) / ideal) : 10_000;
  const minOut = (out * BigInt(10_000 - maxSlippageBps)) / 10_000n;
  return { amountOut: out, impactBps: Math.max(0, impactBps), minOut };
}

// ---- HCS topic messages (reassembling chunks) ------------------------------------------------------------------

export interface TopicMessage { seq: number; consensusAt: string; payer: string; record: AgentRecord | null; raw: string; txId: string | null }
export async function readTopic(topic: string, limit = 500): Promise<TopicMessage[]> {
  const out: TopicMessage[] = [];
  const parts = new Map<string, { total: number; got: Map<number, string>; first: any }>();
  let next: string | null = `/api/v1/topics/${topic}/messages?limit=100&order=asc`;
  while (next && out.length < limit) {
    const page: any = await mirror(next);
    for (const m of page.messages ?? []) {
      const ci = m.chunk_info;
      let text: string | null = null, head = m;
      if (!ci || ci.total === 1) text = b64text(m.message);
      else {
        const key = `${ci.initial_transaction_id.account_id}@${ci.initial_transaction_id.transaction_valid_start}`;
        const p = parts.get(key) ?? { total: ci.total, got: new Map(), first: m };
        p.got.set(ci.number, m.message);
        parts.set(key, p);
        if (p.got.size === p.total) {
          text = Array.from({ length: p.total }, (_, i) => b64text(p.got.get(i + 1)!)).join("");
          head = m; // consensus time of the final chunk is when the whole message exists
          parts.delete(key);
        }
      }
      if (text === null) continue;
      let record: AgentRecord | null = null;
      try { record = JSON.parse(text); } catch { /* not ours */ }
      const it = ci?.initial_transaction_id;
      out.push({ seq: head.sequence_number, consensusAt: head.consensus_timestamp, payer: head.payer_account_id, record, raw: text, txId: it ? `${it.account_id}@${it.transaction_valid_start}` : null });
    }
    next = page.links?.next ?? null;
  }
  return out;
}
function b64text(s: string) { return new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0))); }

// ---- Signing ----------------------------------------------------------------------------------------------------

/** The FlowVault operator: creates agent accounts and topics, and pays for HCS writes. Testnet only. */
export async function operator() {
  const id = await serverSetting("HEDERA_OPERATOR_ID");
  const key = await serverSetting("HEDERA_OPERATOR_KEY");
  if (!id || !key) throw new Error("The Hedera operator isn't configured (HEDERA_OPERATOR_ID / HEDERA_OPERATOR_KEY). Agents can't act.");
  const pk = parseKey(key);
  const client = Client.forTestnet().setOperator(AccountId.fromString(id), pk);
  client.setDefaultMaxTransactionFee(new Hbar(20));
  return { id, key: pk, client };
}
export function parseKey(raw: string) {
  const s = raw.trim().replace(/^0x/, "");
  if (s.startsWith("30")) return PrivateKey.fromStringDer(s);
  return PrivateKey.fromStringECDSA(s);
}
/** A client paid for and signed by the agent's own account. */
export function agentClient(account: string, key: PrivateKey) {
  const c = Client.forTestnet().setOperator(AccountId.fromString(account), key);
  c.setDefaultMaxTransactionFee(new Hbar(20));
  return c;
}

const enc = new TextEncoder();
const b64 = { e: (b: Uint8Array) => btoa(String.fromCharCode(...b)), d: (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)) };
/** The agent's key, sealed to its own account id (authenticated data), so a sealed key moved to another agent won't open. */
export async function sealAgentKey(key: PrivateKey, binding: string) {
  const secret = (await serverSetting("FLOWVAULT_AGENT_KEY_SECRET")) ?? "";
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(binding) }, await aesKey(secret, "hedera:" + binding), enc.encode(key.toStringRaw())));
  return b64.e(iv) + "." + b64.e(data);
}
export async function openAgentKey(sealed: string, binding: string) {
  const secret = (await serverSetting("FLOWVAULT_AGENT_KEY_SECRET")) ?? "";
  const [iv, data] = sealed.split(".");
  const raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64.d(iv), additionalData: enc.encode(binding) }, await aesKey(secret, "hedera:" + binding), b64.d(data));
  return PrivateKey.fromStringECDSA(new TextDecoder().decode(raw));
}

export interface TxResult { txId: string; status: string; consensusAt?: string; receipt?: TransactionReceipt }
async function run(tx: { execute(c: Client): Promise<any> }, client: Client): Promise<TxResult> {
  const resp = await tx.execute(client);
  const txId = resp.transactionId.toString();
  try {
    const receipt: TransactionReceipt = await resp.getReceipt(client);
    return { txId, status: receipt.status.toString(), receipt };
  } catch (e: any) {
    // A network refusal (e.g. AMOUNT_EXCEEDS_ALLOWANCE) arrives here as a receipt status error with the tx id.
    const status = e?.status?.toString?.() ?? String(e?.message ?? e);
    return { txId, status };
  }
}

/** One topic per owner. Only the operator key can submit, so nobody else can write into an agent's record. */
export async function createTopic(memo: string) {
  const op = await operator();
  const r = await run(new TopicCreateTransaction().setTopicMemo(memo.slice(0, 100)).setSubmitKey(op.key.publicKey), op.client);
  if (r.status !== Status.Success.toString()) throw new Error(`Topic create failed: ${r.status}`);
  return { topicId: r.receipt!.topicId!.toString(), txId: r.txId };
}

export async function submitRecord(topic: string, record: AgentRecord): Promise<TxResult & { sequence: number | null }> {
  const op = await operator();
  const resp = await new TopicMessageSubmitTransaction().setTopicId(TopicId.fromString(topic)).setMessage(canonical(record)).setMaxChunks(4).execute(op.client);
  const receipt = await resp.getReceipt(op.client);
  return { txId: resp.transactionId.toString(), status: receipt.status.toString(), sequence: receipt.topicSequenceNumber ? Number(receipt.topicSequenceNumber) : null };
}

/** A fresh ECDSA account for an agent, funded with a little HBAR for its own fees, auto-associating new tokens. */
export async function createAgentAccount(memo: string, initialHbar = 5) {
  const op = await operator();
  const key = PrivateKey.generateECDSA();
  const r = await run(
    new AccountCreateTransaction().setECDSAKeyWithAlias(key).setInitialBalance(new Hbar(initialHbar)).setMaxAutomaticTokenAssociations(10).setAccountMemo(memo.slice(0, 100)),
    op.client,
  );
  if (r.status !== Status.Success.toString()) throw new Error(`Agent account create failed: ${r.status}`);
  return { account: r.receipt!.accountId!.toString(), key, txId: r.txId, evm: "0x" + key.publicKey.toEvmAddress() };
}

export async function associate(account: string, key: PrivateKey, tokens: string[]) {
  return run(new TokenAssociateTransaction().setAccountId(account).setTokenIds(tokens), agentClient(account, key));
}

/** The agent lets the SaucerSwap router take exactly `amount` of `token` from its own account (one trade). */
export async function approveRouter(account: string, key: PrivateKey, token: string, amount: bigint) {
  return run(new AccountAllowanceApproveTransaction().approveTokenAllowance(token, account, SAUCER_V1_ROUTER, amount as any), agentClient(account, key));
}

/** Pull `amount` of `token` from the owner using the owner's allowance. The network refuses anything above it. */
export async function pullApproved(owner: string, account: string, key: PrivateKey, token: string, amount: bigint) {
  const tx = new TransferTransaction()
    .addApprovedTokenTransfer(token, owner, -amount as any)
    .addTokenTransfer(token, account, amount as any)
    .setTransactionMemo("FlowVault agent pull");
  return run(tx, agentClient(account, key));
}

/** Swap exactly `amountIn` of a token for HBAR on SaucerSwap V1, the HBAR going straight to `to`. */
export async function swapExactTokensForHbar(account: string, key: PrivateKey, token: string, amountIn: bigint, minOut: bigint, to: string) {
  const params = new ContractFunctionParameters()
    .addUint256(amountIn.toString() as any)
    .addUint256(minOut.toString() as any)
    .addAddressArray([longZero(token), longZero(WHBAR)])
    .addAddress(await evmAddressOf(to))
    .addUint256(Math.floor(Date.now() / 1000) + 600);
  const r = await run(new ContractExecuteTransaction().setContractId(SAUCER_V1_ROUTER).setGas(SWAP_GAS).setFunction("swapExactTokensForETH", params), agentClient(account, key));
  let amountOut: bigint | null = null;
  if (r.status === Status.Success.toString()) {
    // The mirror node lags consensus by a few seconds; the outcome falls back to the quote's minimum if it never shows.
    for (let i = 0; i < 6 && amountOut === null; i++) {
      await new Promise((ok) => setTimeout(ok, 2000));
      try {
        const rec = await mirror(`/api/v1/contracts/results/${mirrorTxId(r.txId)}`);
        const res: string = (rec.call_result ?? "").slice(2);
        const n = Number(BigInt("0x" + res.slice(64, 128)));
        if (n > 0) amountOut = BigInt("0x" + res.slice(128 + (n - 1) * 64, 192 + (n - 1) * 64));
      } catch { /* not indexed yet */ }
    }
  }
  return { ...r, amountOut };
}

/**
 * A large move waits for the owner. It is scheduled as a PLAIN transfer of the owner's tokens to the agent (not an
 * allowance pull), so it executes only once the owner signs the schedule in their wallet, within `expirySec`.
 */
export async function scheduleOwnerTransfer(owner: string, account: string, key: PrivateKey, token: string, amount: bigint, memo: string, expirySec = 24 * 3600) {
  const inner = new TransferTransaction().addTokenTransfer(token, owner, -amount as any).addTokenTransfer(token, account, amount as any);
  const tx = new ScheduleCreateTransaction()
    .setScheduledTransaction(inner)
    .setScheduleMemo(memo.slice(0, 100))
    .setPayerAccountId(AccountId.fromString(account))
    .setExpirationTime(Timestamp.fromDate(new Date(Date.now() + expirySec * 1000)));
  const r = await run(tx, agentClient(account, key));
  return { ...r, scheduleId: r.receipt?.scheduleId?.toString() ?? null };
}

/** Swap exactly `hbarIn` tinybar for at least `minOut` of `token` on SaucerSwap V1 (used to fund test owners). */
export async function swapExactHbarForTokens(account: string, key: PrivateKey, token: string, hbarIn: bigint, minOut: bigint, to: string) {
  const params = new ContractFunctionParameters()
    .addUint256(minOut.toString() as any)
    .addAddressArray([longZero(WHBAR), longZero(token)])
    .addAddress(await evmAddressOf(to))
    .addUint256(Math.floor(Date.now() / 1000) + 600);
  return run(
    new ContractExecuteTransaction().setContractId(SAUCER_V1_ROUTER).setGas(SWAP_GAS).setPayableAmount(Hbar.fromTinybars(hbarIn.toString())).setFunction("swapExactETHForTokens", params),
    agentClient(account, key),
  );
}

export async function scheduleInfo(scheduleId: string) {
  const s = await mirror(`/api/v1/schedules/${scheduleId}`);
  return { executed: !!s.executed_timestamp, deleted: !!s.deleted, expiresAt: s.expiration_time as string | null, signatures: (s.signatures ?? []).length as number };
}

export { TransactionId };
