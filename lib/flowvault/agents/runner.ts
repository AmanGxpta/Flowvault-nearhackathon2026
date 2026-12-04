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
export async function createAgent(owner: string, init: { kind: StrategyKind; label?: string; params?: Partial<StrategyParams>; limits?: Partial<AgentLimits>; cycleMin?: number; parent?: StoredAgent; reason?: string }) {
  const fleet = await ensureFleet(owner);
  const preset = PRESETS[init.kind];
  const id = crypto.randomUUID();
  const label = await freeLabel(owner, init.label ?? preset.label);
  const now = Date.now();
  const base: Agent = init.parent
    ? spawnVariant(init.parent, id, label, now)
    : { id, label, kind: init.kind, params: { ...preset.params, ...init.params }, limits: { ...preset.limits, ...init.limits }, state: "active", owner, account: null, spendToken: H.TESTNET_USDC, targetToken: "HBAR", generation: 0, parentId: null, createdAt: new Date(now).toISOString(), ensName: null };
  const acct = await H.createAgentAccount(`FlowVault agent ${label} of ${owner}`);
  await H.associate(acct.account, acct.key, [base.spendToken]);
  const sealed = await H.sealAgentKey(acct.key, acct.account);
  // ERC-8004: the agent registers its own identity on Hedera (its key, its HBAR). Not fatal: trading doesn't need it.
  const identity = await registerAgent(acct.key.toStringRaw(), {
    label, description: describeAgent(base, owner), ens: null, hederaAccount: acct.account, hcsTopic: fleet.topicId, web: await agentWebUrl(),
  }).then((r) => ({ ...r, registry: AGENT_REGISTRY_ID })).catch(() => null);
  const a: StoredAgent = { ...base, account: acct.account, evm: acct.evm, identity, cycleMin: init.cycleMin ?? init.parent?.cycleMin ?? DEFAULT_CYCLE_MIN, nextRunAt: new Date(now).toISOString(), lastRunAt: null, seq: 0 };
  await agentPut(a, sealed);
  await hcs(fleet, owner, a.id, lifecycle(a, init.parent ? "spawned" : "created", (init.reason ?? (init.parent ? `variant of ${init.parent.label}` : "created by owner")) + (identity ? `; ERC-8004 agent #${identity.agentId} on Hedera` : "")), { txIds: [acct.txId] });
  return a;
}

export function describeAgent(a: Pick<Agent, "kind" | "params" | "limits">, owner: string) {
  const what = a.kind === "smart_dca" ? `Smart DCA: buys HBAR with USDC every cycle, more below its ${a.params.maWindow}-candle average and less above it, cut when volatility is high` : `Momentum: buys HBAR with USDC only in a confirmed uptrend (fast average above slow, price above fast)`;
  return `FlowVault agent for Hedera account ${owner}. ${what}. Spends only through the owner's allowance: at most ${Number(a.limits.perTradeMax) / 1e6} USDC per trade and ${Number(a.limits.dailyMax) / 1e6} per day; ${Number(a.limits.approvalAbove) / 1e6} USDC or more waits for the owner. Every decision is on HCS before the trade.`;
}
async function agentWebUrl() {
  const { serverSetting } = await import("../server-setting.ts");
  const base = await serverSetting("FLOWVAULT_BASE_URL");
  return base ? `${base.replace(/\/$/, "")}/?view=agents` : null;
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
  try {
    const m = await marketView(now);
    const p = decide(a, m, now);
    let policy = null;
    let impact: Awaited<ReturnType<typeof H.quoteWithImpact>> | null = null;
    if (p.action === "buy") {
      const [allowance, spent] = await Promise.all([
        H.tokenAllowance(a.owner, a.account!, a.spendToken).catch(() => null),
        spentSince(a.owner, a.id, utcMidnight(now)),
      ]);
      impact = await H.quoteWithImpact(p.amountIn, [a.spendToken, H.WHBAR], a.limits.maxSlippageBps).catch(() => null);
      policy = checkPolicy(a, p.amountIn, { spentToday: spent, allowanceLeft: allowance, quoteSlippageBps: impact?.impactBps ?? null });
    }
    a = { ...a, seq: a.seq + 1 };
    const d = decisionRecord(a, a.seq, now, m, p, policy);
    // 1. The decision goes on HCS first.
    const ev = await hcs(fleet, a.owner, a.id, d);
    const hash = ev.hash!;
    let outcome: AgentEvent | undefined;
    const out = (o: Omit<OutcomeRecord, "v" | "type" | "agent" | "seq" | "decision" | "refPrice">) =>
      hcs(fleet, a!.owner, a!.id, { v: RECORD_VERSION, type: "outcome", agent: a!.id, seq: (a = { ...a!, seq: a!.seq + 1 }).seq, decision: hash, refPrice: d.inputs.price, ...o });
    if (p.action === "buy" && policy) {
      const key = await H.openAgentKey((await agentSealedKey(a.id))!, a.account!);
      if (policy.verdict === "pass") {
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
  const appr = await H.approveRouter(a.account!, key, a.spendToken, amountIn);
  if (appr.status !== "SUCCESS") return out({ status: "failed", txIds: [...prior, appr.txId], amountIn: amountIn.toString(), amountOut: null, note: `router approval ${appr.status}` });
  const sw = await H.swapExactTokensForHbar(a.account!, key, a.spendToken, amountIn, minOut, a.owner);
  if (sw.status !== "SUCCESS") {
    // The pulled tokens go back to the owner rather than sitting with the agent.
    const back = await H.returnToOwner(a.account!, key, a.spendToken, amountIn, a.owner).catch(() => null);
    return out({ status: "failed", txIds: [...prior, appr.txId, sw.txId, ...(back ? [back.txId] : [])], amountIn: amountIn.toString(), amountOut: null, note: `swap ${sw.status}${back ? "; tokens returned" : ""}` });
  }
  return out({ status: "filled", txIds: [...prior, appr.txId, sw.txId], amountIn: amountIn.toString(), amountOut: (sw.amountOut ?? minOut).toString() });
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
    if (info.executed) {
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
  const bal = a?.account ? await H.tokenBalance(a.account, ap.token).catch(() => null) : null;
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
  const pick = pickPrune(st.map((s) => ({ agent: s.agent, score: s.score })));
  if (!pick) return { pruned: null, spawned: null, reason: "Nobody is clearly behind yet (or not enough data)." };
  const loser = (await agentGet(pick.agent.id))!;
  const pruned: StoredAgent = { ...loser, state: "pruned", prunedAt: new Date().toISOString(), nextRunAt: null };
  await agentPut(pruned);
  await hcs(fleet, owner, pruned.id, lifecycle(pruned, "pruned", pick.reason));
  const leader = st.filter((s) => s.agent.state === "active" && s.agent.id !== loser.id && s.score.edgeBps !== null).sort((x, y) => y.score.edgeBps! - x.score.edgeBps!)[0];
  const spawned = leader ? await createAgent(owner, { kind: leader.agent.kind, label: `${leader.agent.label}-g${leader.agent.generation + 1}`, parent: leader.agent, reason: `replaces ${loser.label} (${pick.reason})` }) : null;
  return { pruned, spawned, reason: pick.reason };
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
  const results: CycleResult[] = [];
  for (const d of await agentsDue(now)) results.push(await runCycle(d.id, { now }).catch((e) => ({ agentId: d.id, action: "error", verdict: "n/a", why: String(e), error: String(e) })));
  for (const f of await fleetsAll()) await settleApprovals(f.owner).catch(() => []);
  return results;
}

export const fmtUsdc = (n: bigint | string) => (Number(n) / 1e6).toFixed(2);
export type { Approval };
