// The agent loop: read → decide → log to HCS → check → act → log the outcome. And the Arena: score every agent from
// its HCS records, prune the laggard, spawn a variant of the leader. Called by the cron (every 30 minutes), by
// "Run now" in the app, and by the owner's approvals.
//
// Order matters and is the claim we make: the decision record is on HCS (consensus-timestamped) BEFORE the pull,
// so the record can't be written after seeing the result.
import { checkPolicy, decide, decisionRecord, recordHash, RECORD_VERSION, type Agent, type AgentLimits, type AgentRecord, type LifecycleRecord, type OutcomeRecord, type StrategyKind, type StrategyParams } from "./core.ts";
import { pickPrune, score, spawnVariant, type Score } from "./arena.ts";
import * as H from "./hedera.ts";
import { marketView } from "./market.ts";
import { AGENT_REGISTRY_ID, registerAgent } from "./identity.ts";
import * as E from "./ens.ts";
import * as U from "./uniswap.ts";
import { buyConfirmation } from "./x402.ts";
import {
  agentClaim, agentGet, agentList, agentPut, agentSealedKey, agentsDue, approvalList, approvalPut, eventAdd, fleetGet, fleetPut, fleetsAll, spentSince,
  type AgentEvent, type Approval, type Fleet, type StoredAgent,
} from "./store.ts";

export const DEFAULT_CYCLE_MIN = 30;
const CLAIM_MS = 5 * 60_000;

export const PRESETS: Record<StrategyKind, { label: string; params: StrategyParams; limits: AgentLimits }> = {
  smart_dca: {
    label: "dca",
    params: { baseIn: "1000000", maWindow: 16, dipPower: 3, minMultBps: 2500, maxMultBps: 30000, volCap: 0.012 },
    limits: { perTradeMax: "3000000", dailyMax: "30000000", approvalAbove: "2500000", maxSlippageBps: 150 },
  },
  momentum: {
    label: "momentum",
    params: { baseIn: "1000000", maWindow: 24, fastWindow: 6, dipPower: 1, minMultBps: 2500, maxMultBps: 20000, volCap: 0.012 },
    limits: { perTradeMax: "3000000", dailyMax: "30000000", approvalAbove: "2500000", maxSlippageBps: 150 },
  },
};

async function hcs(fleet: Fleet, owner: string, agentId: string, record: AgentRecord, extra: Partial<AgentEvent> = {}) {
  const r = await H.submitRecord(fleet.topicId, record);
  const e: AgentEvent = { id: crypto.randomUUID(), agentId, at: new Date().toISOString(), kind: record.type, record, hash: recordHash(record), hcs: { seq: r.sequence, txId: r.txId }, ...extra };
  await eventAdd(owner, e);
  return e;
}

export async function ensureFleet(owner: string): Promise<Fleet> {
  const f = await fleetGet(owner);
  if (f) return f;
  const t = await H.createTopic(`FlowVault agent fleet of ${owner}: decisions before trades, outcomes after`);
  return fleetPut({ owner, topicId: t.topicId, createdAt: new Date().toISOString(), ensParent: null, ensOwner: null });
}

function lifecycle(a: Agent, event: LifecycleRecord["event"], reason: string): LifecycleRecord {
  return { v: RECORD_VERSION, type: "lifecycle", agent: a.id, event, at: new Date().toISOString(), label: a.label, account: a.account, parent: a.parentId, strategy: { kind: a.kind, gen: a.generation, params: a.params }, limits: a.limits, reason };
}

/** A new agent: its own Hedera account (sealed key), associated with the spend token, announced on HCS. */
export async function createAgent(owner: string, init: { kind: StrategyKind; venue?: "hedera" | "uniswap-sepolia"; label?: string; params?: Partial<StrategyParams>; limits?: Partial<AgentLimits>; cycleMin?: number; parent?: StoredAgent; reason?: string }) {
  const fleet = await ensureFleet(owner);
  const preset = PRESETS[init.kind];
  const id = crypto.randomUUID();
  const label = await freeLabel(owner, init.label ?? preset.label);
  const now = Date.now();
  const base: Agent = init.parent
    ? spawnVariant(init.parent, id, label, now)
    : { id, label, kind: init.kind, params: { ...preset.params, ...init.params }, limits: { ...preset.limits, ...init.limits }, state: "active", owner, account: null, spendToken: H.TESTNET_USDC, targetToken: "HBAR", generation: 0, parentId: null, createdAt: new Date(now).toISOString(), ensName: null };
  const venue = init.venue ?? init.parent?.venue ?? "hedera";
  let ownerEvm: string | null = null;
  if (venue === "uniswap-sepolia") {
    ownerEvm = await H.accountInfo(owner).then((x) => x.evm).catch(() => null);
    if (!ownerEvm || /^0x0{24}/.test(ownerEvm)) throw new Error("A Uniswap agent needs an owner with an Ethereum address (sign in with MetaMask).");
    base.spendToken = U.SEPOLIA_USDC;
    base.targetToken = "ETH";
  }
  const acct = await H.createAgentAccount(`FlowVault agent ${label} of ${owner}`, 12);
  if (venue === "hedera") await H.associate(acct.account, acct.key, [base.spendToken]);
  const sealed = await H.sealAgentKey(acct.key, acct.account);
  // ERC-8004: the agent registers its own identity on Hedera (its key, its HBAR). Not fatal: trading doesn't need it.
  const identity = await registerIdentity(acct.key.toStringRaw(), acct.evm, { id, label, description: describeAgent(base, owner), hederaAccount: acct.account, hcsTopic: fleet.topicId });
  // A Uniswap agent signs on Sepolia with the same key: a little Sepolia ETH from the operator for its gas.
  if (venue === "uniswap-sepolia") await E.fundSepolia(acct.evm as `0x${string}`, 10_000_000_000_000_000n).catch(() => null);
  const a: StoredAgent = { ...base, venue, ownerEvm, account: acct.account, evm: acct.evm, identity, cycleMin: init.cycleMin ?? init.parent?.cycleMin ?? DEFAULT_CYCLE_MIN, nextRunAt: new Date(now).toISOString(), lastRunAt: null, seq: 0 };
  await agentPut(a, sealed);
  if (fleet.ensFleet) await nameAgent(fleet, a, acct.key.toStringRaw()).catch(() => null);
  await hcs(fleet, owner, a.id, lifecycle({ ...a, ensName: (await agentGet(a.id))?.ensName ?? null }, init.parent ? "spawned" : "created", (init.reason ?? (init.parent ? `variant of ${init.parent.label}` : "created by owner")) + (identity ? `; ERC-8004 agent #${identity.agentId} on Hedera` : "")), { txIds: [acct.txId] });
  return a;
}

/** ERC-8004 registration by the agent itself. A brand-new account is unknown to the JSON-RPC relay for a few seconds,
 * so wait until the mirror node shows it, then try up to three times. Null if it still fails (retried next cycle). */
async function registerIdentity(rawKey: string, evm: string, c: { id: string; label: string; description: string; hederaAccount: string; hcsTopic: string; ens?: string | null }) {
  for (let i = 0; i < 8; i++) {
    const seen = await H.mirror(`/api/v1/accounts/${evm}`).then(() => true).catch(() => false);
    if (seen) break;
    await new Promise((ok) => setTimeout(ok, 1500));
  }
  // The registry stores a short URL to the agent's live card (served by /api/agents/card); without a public base URL
  // (local runs) a minimal data: URI. A long on-chain document costs more gas than it's worth.
  const base = await baseUrl();
  const uri = base ? `${base}/api/agents/card?id=${c.id}` : `data:application/json,${encodeURIComponent(JSON.stringify({ name: `flowvault-${c.label}`, hedera: c.hederaAccount, hcs: c.hcsTopic }))}`;
  for (let i = 0; i < 2; i++) {
    try {
      const r = await registerAgent(rawKey, uri);
      return { ...r, registry: AGENT_REGISTRY_ID, uri };
    } catch {
      await new Promise((ok) => setTimeout(ok, 3000));
    }
  }
  return null;
}

export function describeAgent(a: Pick<Agent, "kind" | "params" | "limits">, owner: string) {
  const what = a.kind === "smart_dca" ? `Smart DCA: buys HBAR with USDC every cycle, more below its ${a.params.maWindow}-candle average and less above it, cut when volatility is high` : `Momentum: buys HBAR with USDC only in a confirmed uptrend (fast average above slow, price above fast)`;
  return `FlowVault agent for Hedera account ${owner}. ${what}. Spends only through the owner's allowance: at most ${Number(a.limits.perTradeMax) / 1e6} USDC per trade and ${Number(a.limits.dailyMax) / 1e6} per day; ${Number(a.limits.approvalAbove) / 1e6} USDC or more waits for the owner. Every decision is on HCS before the trade.`;
}
async function baseUrl() {
  const { serverSetting } = await import("../server-setting.ts");
  const base = await serverSetting("FLOWVAULT_BASE_URL");
  return base ? base.replace(/\/$/, "") : null;
}
async function agentWebUrl() {
  const base = await baseUrl();
  return base ? `${base}/?view=agents` : null;
}

/** <label>.<fleet>.flowvault.eth for one agent, and its ERC-8004 registration file updated to name it. */
export async function nameAgent(fleet: Fleet, a: StoredAgent, rawKey: string) {
  if (!fleet.ensFleet || !a.evm || a.ens) return a;
  const n = await E.createAgentName({
    fleetLabel: fleet.ensFleet.label, label: a.label, agentEvm: a.evm as `0x${string}`, agentKey: rawKey, hederaAccount: a.account!, hcsTopic: fleet.topicId,
    erc8004Id: a.identity?.agentId ?? null, context: describeAgent(a, a.owner), web: await agentWebUrl(), mcp: (await baseUrl()) ? `${await baseUrl()}/api/agents/mcp` : null,
    strategy: `${a.kind} gen ${a.generation}: ${JSON.stringify(a.params)}`, parent: a.parentId ? (await agentGet(a.parentId))?.ensName ?? null : null,
  });
  const named: StoredAgent = { ...a, ensName: n.name, ens: { name: n.name, resolver: n.resolver, txs: n.txs, scoreSet: null } };
  await agentPut(named);
  return named;
}

/** Owner picks the fleet's name: <label>.flowvault.eth, then every active agent gets its own name under it. */
export async function nameFleet(owner: string, label: string, ownerEvm: `0x${string}` | null) {
  const clean = label.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 32);
  if (clean.length < 3) throw new Error("Pick a fleet name of at least 3 letters or digits.");
  let fleet = await ensureFleet(owner);
  if (!fleet.ensFleet) {
    const f = await E.ensureFleetName(clean, ownerEvm, { description: `FlowVault agent fleet of Hedera account ${owner}`, "hedera.account": owner, "hedera.hcs-topic": fleet.topicId, ...(await agentWebUrl() ? { url: (await agentWebUrl())! } : {}) });
    fleet = await fleetPut({ ...fleet, ensFleet: { label: clean, name: f.name, registry: f.registry, txs: f.txs } });
  }
  const named: string[] = [];
  for (const a of await agentList(owner)) {
    if (a.state === "pruned" || a.ens) continue;
    const key = await H.openAgentKey((await agentSealedKey(a.id))!, a.account!);
    const n = await nameAgent(fleet, a, key.toStringRaw());
    if (n.ensName) named.push(n.ensName);
  }
  return { fleet: fleet.ensFleet, named };
}

async function freeLabel(owner: string, want: string) {
  const taken = new Set((await agentList(owner)).map((a) => a.label));
  const clean = want.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 24) || "agent";
  if (!taken.has(clean)) return clean;
  for (let i = 2; ; i++) if (!taken.has(`${clean}-${i}`)) return `${clean}-${i}`;
}

const utcMidnight = (now: number) => now - (now % 864e5);

export interface CycleResult { agentId: string; action: string; verdict: string; why: string; event?: AgentEvent; outcome?: AgentEvent; error?: string }

/** One decision cycle for one agent. `force` runs it now even if it isn't due (still claimed, so never doubled). */
export async function runCycle(agentId: string, opts: { force?: boolean; now?: number } = {}): Promise<CycleResult> {
  const now = opts.now ?? Date.now();
  let a = await agentGet(agentId);
  if (!a) throw new Error("No such agent.");
  if (a.state !== "active") return { agentId, action: "none", verdict: "n/a", why: `Agent is ${a.state}.` };
  const expected = a.nextRunAt ? Date.parse(a.nextRunAt) : null;
  if (!opts.force && (expected === null || expected > now)) return { agentId, action: "none", verdict: "n/a", why: "Not due." };
  if (!(await agentClaim(agentId, expected, now + CLAIM_MS))) return { agentId, action: "none", verdict: "n/a", why: "Already running." };
  const fleet = (await fleetGet(a.owner))!;
  await H.ensureFeeBalance(a.account!).catch(() => null);
  if (!a.identity && a.evm && (a.identityTries ?? 0) < 3) {
    const key = await H.openAgentKey((await agentSealedKey(a.id))!, a.account!);
    a = { ...a, identityTries: (a.identityTries ?? 0) + 1 };
    const identity = (await H.hbarBalance(a.account!).catch(() => 0n)) > 300_000_000n ? await registerIdentity(key.toStringRaw(), a.evm!, { id: a.id, label: a.label, description: describeAgent(a, a.owner), hederaAccount: a.account!, hcsTopic: fleet.topicId, ens: a.ensName ?? null }) : null;
    if (identity) a = { ...a, identity }; // saved with the cycle (an early save would undo the claim)
  }
  try {
    const uni = a.venue === "uniswap-sepolia";
    const m = await marketView(now, uni ? "ETH" : "HBAR");
    // x402: the agent pays (0.01 HBAR, its own account) for a three-source price confirmation before deciding.
    const base = await baseUrl();
    const paidKey = base ? await H.openAgentKey((await agentSealedKey(a.id))!, a.account!) : null;
    // In-process: a Worker can't fetch its own workers.dev URL, so the same handler gets a real Request; the x402
    // exchange (402 → signed payment → facilitator verify and settle) is unchanged.
    const { confirmHandler } = await import("./x402-confirm.ts");
    const paid = base && paidKey ? await buyConfirmation(base, a.account!, paidKey, uni ? "ETH" : "HBAR", (u, init) => confirmHandler(new Request(u, init))) : null;
    let p = decide(a, m, now);
    const last = m.candles[m.candles.length - 1]?.close;
    if (paid && last && p.action === "buy" && Math.abs(paid.price - last) / last > 0.03) {
      p = { ...p, action: "hold", amountIn: 0n, why: `Holding: the paid confirmation (${paid.price}) disagrees with the candles (${last}) by more than 3%.` };
    } else if (paid) p = { ...p, why: `${p.why} Confirmed by paid data (x402): median ${paid.price} across ${paid.sources.map((x) => x.source).join(", ")}.` };
    let policy = null;
    let impact: Awaited<ReturnType<typeof H.quoteWithImpact>> | null = null;
    if (p.action === "buy") {
      const [allowance, spent] = await Promise.all([
        uni ? Promise.resolve(null) : H.tokenAllowance(a.owner, a.account!, a.spendToken).catch(() => null),
        spentSince(a.owner, a.id, utcMidnight(now)),
      ]);
      if (uni) {
        // Uniswap on Sepolia: the owner's ERC-20 allowance to the agent's address, and the Trading API's own quote.
        const [al, q] = await Promise.all([
          U.allowance(a.ownerEvm as `0x${string}`, a.evm as `0x${string}`, a.spendToken as `0x${string}`).catch(() => null),
          U.quote(a.evm as `0x${string}`, a.spendToken as `0x${string}`, U.NATIVE, p.amountIn, a.limits.maxSlippageBps / 100).catch(() => null),
        ]);
        impact = q ? { amountOut: q.amountOut, impactBps: q.impactBps, minOut: q.minOut } : null;
        policy = checkPolicy(a, p.amountIn, { spentToday: spent, allowanceLeft: al, quoteSlippageBps: impact?.impactBps ?? null });
      } else {
        impact = await H.quoteWithImpact(p.amountIn, [a.spendToken, H.WHBAR], a.limits.maxSlippageBps).catch(() => null);
        policy = checkPolicy(a, p.amountIn, { spentToday: spent, allowanceLeft: allowance, quoteSlippageBps: impact?.impactBps ?? null });
      }
    }
    a = { ...a, seq: a.seq + 1 };
    const d = { ...decisionRecord(a, a.seq, now, m, p, policy), ...(paid ? { paid: { scheme: "x402" as const, network: "hedera:testnet", amount: paid.amount, txId: paid.txId, median: paid.price, sources: paid.sources } } : {}) };
    // 1. The decision goes on HCS first.
    const ev = await hcs(fleet, a.owner, a.id, d);
    const hash = ev.hash!;
    let outcome: AgentEvent | undefined;
    const out = (o: Omit<OutcomeRecord, "v" | "type" | "agent" | "seq" | "decision" | "refPrice">) =>
      hcs(fleet, a!.owner, a!.id, { v: RECORD_VERSION, type: "outcome", agent: a!.id, seq: (a = { ...a!, seq: a!.seq + 1 }).seq, decision: hash, refPrice: d.inputs.price, ...o });
    if (p.action === "buy" && policy) {
      const key = await H.openAgentKey((await agentSealedKey(a.id))!, a.account!);
      if (uni && policy.verdict === "pass") {
        // 2u. Uniswap: pull within the ERC-20 allowance (a pull above it is sent and reverts), swap, pay the owner.
        const raw = key.toStringRaw();
        const pull = await U.pull(raw, a.ownerEvm as `0x${string}`, p.amountIn, a.spendToken as `0x${string}`);
        if (pull.status !== "SUCCESS") outcome = await out({ status: pull.status === "REFUSED_BY_TOKEN" ? "refused_by_network" : "failed", txIds: pull.txHash ? [pull.txHash] : [], amountIn: p.amountIn.toString(), amountOut: null, note: pull.status });
        else {
          const sw = await U.swapAndPay(raw, a.spendToken as `0x${string}`, U.NATIVE, p.amountIn, a.limits.maxSlippageBps / 100, a.ownerEvm as `0x${string}`).catch((e) => ({ status: (e as Error).message, txs: [] as string[], amountOut: null }));
          outcome = await out(sw.status === "SUCCESS"
            ? { status: "filled", txIds: [pull.txHash!, ...sw.txs], amountIn: p.amountIn.toString(), amountOut: (sw.amountOut ?? 0n).toString(), note: "uniswap:sepolia" }
            : { status: "failed", txIds: [pull.txHash!, ...sw.txs], amountIn: p.amountIn.toString(), amountOut: null, note: `uniswap ${sw.status}` });
        }
      } else if (uni && policy.verdict === "approval") {
        const id = "transfer:" + crypto.randomUUID();
        await approvalPut({ agentId: a.id, owner: a.owner, amount: p.amountIn.toString(), token: a.spendToken, decisionHash: hash, refPrice: d.inputs.price, maxSlippageBps: a.limits.maxSlippageBps, status: "pending", createdAt: new Date(now).toISOString(), scheduleId: id, mode: "transfer", agentEvm: a.evm ?? null, txId: "", chain: "sepolia" });
        outcome = await out({ status: "scheduled", txIds: [], amountIn: p.amountIn.toString(), amountOut: null, note: `waiting for the owner to send ${fmtUsdc(p.amountIn)} USDC on Sepolia (${id})` });
      } else if (policy.verdict === "pass") {
        // 2. Pull this trade's amount with the owner's allowance (the network enforces the cap), swap, pay the owner.
        const pull = await H.pullApproved(a.owner, a.account!, key, a.spendToken, p.amountIn);
        if (pull.status !== "SUCCESS") {
          outcome = await out({ status: pull.status === "AMOUNT_EXCEEDS_ALLOWANCE" || pull.status === "SPENDER_DOES_NOT_HAVE_ALLOWANCE" ? "refused_by_network" : "failed", txIds: [pull.txId], amountIn: p.amountIn.toString(), amountOut: null, note: pull.status });
        } else {
          outcome = await swapAndSettle(a, key, p.amountIn, impact!.minOut, [pull.txId], out);
        }
      } else if (policy.verdict === "approval") {
        // 3. Large: waits for the owner. A Hedera-native wallet signs a scheduled transfer; a MetaMask owner (ECDSA
        //    account) approves by sending exactly this amount to the agent. Either way the swap happens only after.
        const keyType = await H.accountInfo(a.owner).then((x) => x.keyType).catch(() => null);
        const base = { agentId: a.id, owner: a.owner, amount: p.amountIn.toString(), token: a.spendToken, decisionHash: hash, refPrice: d.inputs.price, maxSlippageBps: a.limits.maxSlippageBps, status: "pending" as const, createdAt: new Date(now).toISOString() };
        if (keyType === "ECDSA_SECP256K1") {
          const id = "transfer:" + crypto.randomUUID();
          await approvalPut({ ...base, scheduleId: id, mode: "transfer", agentEvm: a.evm ?? null, txId: "" });
          outcome = await out({ status: "scheduled", txIds: [], amountIn: p.amountIn.toString(), amountOut: null, note: `waiting for the owner to send ${fmtUsdc(p.amountIn)} USDC (${id})` });
        } else {
          const s = await H.scheduleOwnerTransfer(a.owner, a.account!, key, a.spendToken, p.amountIn, `FlowVault ${a.label}: ${fmtUsdc(p.amountIn)} USDC → HBAR, needs your signature`);
          if (s.scheduleId) {
            await approvalPut({ ...base, scheduleId: s.scheduleId, mode: "schedule", txId: s.txId });
            outcome = await out({ status: "scheduled", txIds: [s.txId], amountIn: p.amountIn.toString(), amountOut: null, note: `schedule ${s.scheduleId}` });
          } else outcome = await out({ status: "failed", txIds: [s.txId], amountIn: p.amountIn.toString(), amountOut: null, note: s.status });
        }
      }
    }
    a = { ...a, lastRunAt: new Date(now).toISOString(), nextRunAt: new Date(now + a.cycleMin * 60_000).toISOString() };
    // A named agent keeps its own ENS records current, signing with its own key (EAC: only its resolver, only text).
    if (a.ens && (!a.ens.syncedAt || now - Date.parse(a.ens.syncedAt) > 25 * 60_000)) {
      const summary = `${p.action === "hold" ? "hold" : `buy ${fmtUsdc(p.amountIn)} USDC`} · ${policy?.verdict ?? "n/a"}${outcome?.record?.type === "outcome" ? ` · ${outcome.record.status}` : ""} · HCS #${ev.hcs?.seq ?? "?"} · ${new Date(now).toISOString()}`;
      const key = await H.openAgentKey((await agentSealedKey(a.id))!, a.account!);
      const base = await baseUrl();
      const hash = await E.agentSetTexts(key.toStringRaw(), a.ens.resolver as `0x${string}`, a.ens.name, {
        "flowvault.status": a.state, "flowvault.last-decision": summary, ...(base ? { "agent-endpoint[mcp]": `${base}/api/agents/mcp` } : {}),
      }).catch(() => null);
      if (hash) a = { ...a, ens: { ...a.ens, syncedAt: new Date(now).toISOString(), syncTx: hash } };
    }
    await agentPut(a);
    return { agentId, action: p.action, verdict: policy?.verdict ?? "n/a", why: p.why, event: ev, outcome };
  } catch (e) {
    const msg = (e as Error).message;
    await eventAdd(a.owner, { id: crypto.randomUUID(), agentId, at: new Date().toISOString(), kind: "error", note: msg });
    await agentPut({ ...a, nextRunAt: new Date(now + a.cycleMin * 60_000).toISOString() });
    return { agentId, action: "error", verdict: "n/a", why: msg, error: msg };
  }
}

type OutFn = (o: Omit<OutcomeRecord, "v" | "type" | "agent" | "seq" | "decision" | "refPrice">) => Promise<AgentEvent>;
async function swapAndSettle(a: StoredAgent, key: Awaited<ReturnType<typeof H.openAgentKey>>, amountIn: bigint, minOut: bigint, prior: string[], out: OutFn) {
  // The router may take from the agent's OWN account only what the agent holds for a moment (one pulled trade), so a
  // standing router approval is approved once, not per trade.
  const txs = [...prior];
  if ((await H.tokenAllowance(a.account!, H.SAUCER_V1_ROUTER, a.spendToken).catch(() => 0n)) < amountIn) {
    const appr = await H.approveRouter(a.account!, key, a.spendToken, 1_000_000_000_000n);
    txs.push(appr.txId);
    if (appr.status !== "SUCCESS") {
      const back = await H.returnToOwner(a.account!, key, a.spendToken, amountIn, a.owner).catch(() => null);
      return out({ status: "failed", txIds: [...txs, ...(back ? [back.txId] : [])], amountIn: amountIn.toString(), amountOut: null, note: `router approval ${appr.status}${back ? "; tokens returned" : ""}` });
    }
  }
  const sw = await H.swapExactTokensForHbar(a.account!, key, a.spendToken, amountIn, minOut, a.owner);
  txs.push(sw.txId);
  if (sw.status !== "SUCCESS") {
    // The pulled tokens go back to the owner rather than sitting with the agent.
    const back = await H.returnToOwner(a.account!, key, a.spendToken, amountIn, a.owner).catch(() => null);
    return out({ status: "failed", txIds: [...txs, ...(back ? [back.txId] : [])], amountIn: amountIn.toString(), amountOut: null, note: `swap ${sw.status}${back ? "; tokens returned" : ""}` });
  }
  return out({ status: "filled", txIds: txs, amountIn: amountIn.toString(), amountOut: (sw.amountOut ?? minOut).toString() });
}

/** Large moves: once the owner's signature executes the schedule, the agent swaps; an expired one is recorded. */
export async function settleApprovals(owner: string) {
  const fleet = await fleetGet(owner);
  if (!fleet) return [];
  const done: string[] = [];
  for (const ap of await approvalList(owner, ["pending", "executed"])) {
    const info = ap.mode === "transfer" ? await transferInfo(ap) : await H.scheduleInfo(ap.scheduleId).catch(() => null);
    if (!info) continue;
    let a = await agentGet(ap.agentId);
    if (!a) continue;
    const out: OutFn = async (o) => {
      a = { ...a!, seq: a!.seq + 1 };
      await agentPut(a);
      return hcs(fleet, owner, a.id, { v: RECORD_VERSION, type: "outcome", agent: a.id, seq: a.seq, decision: ap.decisionHash, refPrice: ap.refPrice, ...o });
    };
    if (info.executed && a.venue === "uniswap-sepolia") {
      const key = await H.openAgentKey((await agentSealedKey(a.id))!, a.account!);
      await approvalPut({ ...ap, status: "executed" });
      const sw = await U.swapAndPay(key.toStringRaw(), ap.token as `0x${string}`, U.NATIVE, BigInt(ap.amount), ap.maxSlippageBps / 100, a.ownerEvm as `0x${string}`).catch((e) => ({ status: (e as Error).message, txs: [] as string[], amountOut: null }));
      await out(sw.status === "SUCCESS" ? { status: "filled", txIds: sw.txs, amountIn: ap.amount, amountOut: (sw.amountOut ?? 0n).toString(), note: "uniswap:sepolia, approved by transfer" } : { status: "failed", txIds: sw.txs, amountIn: ap.amount, amountOut: null, note: `uniswap ${sw.status}` });
      await approvalPut({ ...ap, status: sw.status === "SUCCESS" ? "swapped" : "failed" });
      done.push(ap.scheduleId);
    } else if (info.executed) {
      const key = await H.openAgentKey((await agentSealedKey(a.id))!, a.account!);
      const q = await H.quoteWithImpact(BigInt(ap.amount), [ap.token, H.WHBAR], ap.maxSlippageBps);
      await approvalPut({ ...ap, status: "executed" });
      const ev = await swapAndSettle(a, key, BigInt(ap.amount), q.minOut, [ap.txId], out);
      await approvalPut({ ...ap, status: ev.record?.type === "outcome" && ev.record.status === "filled" ? "swapped" : "failed" });
      done.push(ap.scheduleId);
    } else if (info.deleted || (info.expiresAt && Number(info.expiresAt) * 1000 < Date.now())) {
      await approvalPut({ ...ap, status: "expired" });
      await out({ status: "expired", txIds: [ap.txId], amountIn: ap.amount, amountOut: null, note: "owner didn't sign before the schedule expired" });
      done.push(ap.scheduleId);
    }
  }
  return done;
}

/** A transfer approval counts as signed once the agent holds the amount; it expires after a day. */
async function transferInfo(ap: Approval) {
  const a = await agentGet(ap.agentId);
  const bal = a?.venue === "uniswap-sepolia" ? (a.evm ? await U.balance(a.evm as `0x${string}`, ap.token as `0x${string}`).catch(() => null) : null) : a?.account ? await H.tokenBalance(a.account, ap.token).catch(() => null) : null;
  return { executed: bal !== null && bal >= BigInt(ap.amount), deleted: false, expiresAt: String((Date.parse(ap.createdAt) + 864e5) / 1000), signatures: 0 };
}

export interface Standing { agent: StoredAgent; score: Score }

/** Scores every agent from the HCS topic (not the local cache), so the app shows what Verify would show. */
export async function standings(owner: string): Promise<{ fleet: Fleet | null; standings: Standing[] }> {
  const fleet = await fleetGet(owner);
  const agents = await agentList(owner);
  if (!fleet) return { fleet, standings: agents.map((agent) => ({ agent, score: score([]) })) };
  // Only the operator key can submit to the topic (its submit key), so every message on it is FlowVault's own.
  const msgs = await H.readTopic(fleet.topicId, 2000).catch(() => []);
  const byAgent = new Map<string, AgentRecord[]>();
  for (const m of msgs) if (m.record?.agent) (byAgent.get(m.record.agent) ?? byAgent.set(m.record.agent, []).get(m.record.agent)!).push(m.record);
  return { fleet, standings: agents.map((agent) => ({ agent, score: score(byAgent.get(agent.id) ?? []) })) };
}

/** One Arena round: prune the laggard (if any), spawn a variant of the leader in its place. */
export async function runArena(owner: string) {
  const { fleet, standings: st } = await standings(owner);
  if (!fleet) return { pruned: null, spawned: null, reason: "No fleet yet." };
  await publishScores(st).catch(() => null);
  const pick = pickPrune(st.map((s) => ({ agent: s.agent, score: s.score })));
  if (!pick) return { pruned: null, spawned: null, reason: "Nobody is clearly behind yet (or not enough data)." };
  const loser = (await agentGet(pick.agent.id))!;
  const pruned: StoredAgent = { ...loser, state: "pruned", prunedAt: new Date().toISOString(), nextRunAt: null };
  await agentPut(pruned);
  if (fleet.ensFleet && loser.ens) await E.pruneAgentName(fleet.ensFleet.label, loser.label, loser.ens.resolver as `0x${string}`, pick.reason).catch(() => null);
  await hcs(fleet, owner, pruned.id, lifecycle(pruned, "pruned", pick.reason));
  const leader = st.filter((s) => s.agent.state === "active" && s.agent.id !== loser.id && s.score.edgeBps !== null).sort((x, y) => y.score.edgeBps! - x.score.edgeBps!)[0];
  const spawned = leader ? await createAgent(owner, { kind: leader.agent.kind, label: `${leader.agent.label}-g${leader.agent.generation + 1}`, parent: leader.agent, reason: `replaces ${loser.label} (${pick.reason})` }) : null;
  return { pruned, spawned, reason: pick.reason };
}

/** Each named agent writes its own Arena score into its ENS record, signing with its own key (EAC-delegated). */
async function publishScores(st: Standing[]) {
  for (const { agent: a, score: sc } of st) {
    if (a.state !== "active" || !a.ens) continue;
    const text = sc.status === "scored" ? `${sc.edgeBps! > 0 ? "+" : ""}${sc.edgeBps} bps vs plain DCA over ${sc.cycles} cycles, ${sc.fills} fills` : `not enough data (${sc.cycles}/8 cycles, ${sc.fills}/4 fills)`;
    if (a.ens.scoreSet === text) continue;
    const key = await H.openAgentKey((await agentSealedKey(a.id))!, a.account!);
    await E.agentSetTexts(key.toStringRaw(), a.ens.resolver as `0x${string}`, a.ens.name, { "flowvault.score": text, "flowvault.scored-at": new Date().toISOString() });
    await agentPut({ ...a, ens: { ...a.ens, scoreSet: text } });
  }
}

export async function setState(owner: string, agentId: string, state: "active" | "paused") {
  const a = await agentGet(agentId);
  if (!a || a.owner !== owner) throw new Error("No such agent.");
  if (a.state === "pruned") throw new Error("A pruned agent can't come back; spawn a new one.");
  const next: StoredAgent = { ...a, state, nextRunAt: state === "active" ? new Date().toISOString() : null };
  await agentPut(next);
  await hcs((await fleetGet(owner))!, owner, a.id, lifecycle(next, state === "active" ? "resumed" : "paused", "by owner"));
  return next;
}

/** Cron: every due agent across every fleet, then pending approvals. */
export async function runDueAgents(now = Date.now()) {
  // In parallel: each agent signs with its own account, so cycles don't contend, and one slow agent can't use up the
  // whole cron invocation and starve the rest.
  const due = await agentsDue(now);
  const results: CycleResult[] = await Promise.all(due.map((d) => runCycle(d.id, { now }).catch((e) => ({ agentId: d.id, action: "error", verdict: "n/a", why: String(e), error: String(e) }))));
  for (const f of await fleetsAll()) await settleApprovals(f.owner).catch(() => []);
  return results;
}

export const fmtUsdc = (n: bigint | string) => (Number(n) / 1e6).toFixed(2);
export type { Approval };
