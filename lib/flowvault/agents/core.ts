// Agent fleet, pure core (ETHGlobal Agentic Markets). What an agent is, how each strategy decides, the rules every
// proposal must pass, and the decision record that is written to Hedera Consensus Service BEFORE anything moves.
//
// The goal every agent shares: turn the owner's spend budget (a stablecoin, by default testnet USDC) into the target
// asset (HBAR) at a better average cost than a plain DCA would. Strategies differ only in when and how much they buy.
//
// Amounts are bigint base units. Prices are a signal (floats); they size a multiplier in basis points, never an
// amount directly. Unknown or stale evidence holds: an agent never trades on data it couldn't read.
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";

export type StrategyKind = "smart_dca" | "momentum";
export type AgentState = "active" | "paused" | "pruned";

export interface StrategyParams {
  /** Plain-DCA amount per cycle, spend-token base units (decimal string). The benchmark buys exactly this. */
  baseIn: string;
  /** Moving-average window, in candles. */
  maWindow: number;
  /** smart_dca: how hard to lean into dips (multiplier = (ma/price)^dipPower). momentum: unused. */
  dipPower: number;
  /** Bounds on the size multiplier, basis points of baseIn (e.g. 2500 = 0.25x, 30000 = 3x). */
  minMultBps: number;
  maxMultBps: number;
  /** Realised volatility (per-candle stdev of log returns) above which size is scaled down. */
  volCap: number;
  /** momentum: short MA window; buys only while short MA > long MA and price > short MA. */
  fastWindow?: number;
}

export interface AgentLimits {
  /** Largest single pull, spend-token base units. */
  perTradeMax: string;
  /** Most the agent may pull per UTC day. */
  dailyMax: string;
  /** At or above this, the trade becomes a Hedera scheduled transaction that waits for the owner's signature. */
  approvalAbove: string;
  /** Worst accepted slippage against the pool quote, basis points. */
  maxSlippageBps: number;
}

export interface Agent {
  id: string;
  /** The label under the owner's ENS name: dca → dca.<owner>.flowvault.eth */
  label: string;
  kind: StrategyKind;
  params: StrategyParams;
  limits: AgentLimits;
  state: AgentState;
  /** Owner's Hedera account (0.0.x) that grants the allowance and receives every fill. */
  owner: string;
  /** The agent's own Hedera account (0.0.x). The owner's allowance is granted to this account only. */
  account: string | null;
  /** Spend token (HTS id) and target token. */
  spendToken: string;
  targetToken: string;
  generation: number;
  parentId: string | null;
  createdAt: string;
  prunedAt?: string | null;
  ensName?: string | null;
}

export interface Candle { t: number; close: number }

export interface MarketView {
  candles: Candle[];
  /** Latest price from a second, independent source; used to refuse when the two disagree. */
  crossCheck: { price: number; source: string; at: number } | null;
  source: string;
  observedAt: number;
}

export interface Proposal {
  action: "buy" | "hold";
  amountIn: bigint;
  multBps: number;
  why: string;
  /** What the strategy considered and turned down this cycle. */
  rejected: { option: string; reason: string }[];
  signals: Record<string, number>;
}

const STALE_MS = 90 * 60_000;
const MAX_SOURCE_GAP = 0.03;

export const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
export function realisedVol(closes: number[]) {
  const r: number[] = [];
  for (let i = 1; i < closes.length; i++) r.push(Math.log(closes[i] / closes[i - 1]));
  if (r.length < 2) return 0;
  const m = mean(r);
  return Math.sqrt(r.reduce((a, x) => a + (x - m) ** 2, 0) / (r.length - 1));
}
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Holds unless the market data is fresh, long enough and agrees with the second source. */
export function dataProblem(m: MarketView, need: number, now: number): string | null {
  if (m.candles.length < need) return `only ${m.candles.length} candles, need ${need}`;
  const last = m.candles[m.candles.length - 1];
  if (!(last.close > 0)) return "last price unreadable";
  if (now - last.t > STALE_MS) return `price is ${Math.round((now - last.t) / 60_000)} min old`;
  if (m.crossCheck) {
    const gap = Math.abs(m.crossCheck.price - last.close) / last.close;
    if (gap > MAX_SOURCE_GAP) return `${m.source} and ${m.crossCheck.source} disagree by ${(gap * 100).toFixed(1)}%`;
  }
  return null;
}

export function decide(agent: Pick<Agent, "kind" | "params">, m: MarketView, now: number): Proposal {
  const p = agent.params;
  const base = BigInt(p.baseIn);
  const need = Math.max(p.maWindow, p.fastWindow ?? 0) + 1;
  const bad = dataProblem(m, need, now);
  if (bad) return { action: "hold", amountIn: 0n, multBps: 0, why: `Holding: ${bad}.`, rejected: [], signals: {} };
  const closes = m.candles.map((c) => c.close);
  const price = closes[closes.length - 1];
  const ma = mean(closes.slice(-p.maWindow));
  const vol = realisedVol(closes.slice(-p.maWindow - 1));
  const volScale = vol > p.volCap ? p.volCap / vol : 1;
  const signals: Record<string, number> = { price, ma: round(ma), vol: round(vol), volScale: round(volScale) };
  const rejected: Proposal["rejected"] = [];

  let mult: number;
  let why: string;
  if (agent.kind === "smart_dca") {
    const raw = (ma / price) ** p.dipPower;
    mult = raw * volScale;
    signals.dip = round(ma / price - 1);
    why = price < ma
      ? `Price ${fmt(price)} is ${pct(1 - price / ma)} below its ${p.maWindow}-candle average ${fmt(ma)}: buying more than the plain amount.`
      : `Price ${fmt(price)} is ${pct(price / ma - 1)} above its average ${fmt(ma)}: buying less than the plain amount.`;
    if (volScale < 1) why += ` Volatility ${pct(vol)} per candle is above the ${pct(p.volCap)} cap, so size is cut to ${pct(volScale)}.`;
    rejected.push({ option: "buy the plain amount", reason: price < ma ? "price is below average, the dip is worth leaning into" : "price is above average, paying up is what the benchmark does" });
  } else {
    const fast = mean(closes.slice(-(p.fastWindow ?? 4)));
    signals.fast = round(fast);
    const up = fast > ma && price > fast;
    if (!up) {
      rejected.push({ option: "buy the plain amount", reason: `no uptrend: fast average ${fmt(fast)} vs slow ${fmt(ma)}, price ${fmt(price)}` });
      return { action: "hold", amountIn: 0n, multBps: 0, why: `Holding: no confirmed uptrend (price ${fmt(price)}, fast ${fmt(fast)}, slow ${fmt(ma)}).`, rejected, signals };
    }
    mult = 1.5 * volScale;
    why = `Uptrend confirmed: price ${fmt(price)} > fast average ${fmt(fast)} > slow average ${fmt(ma)}. Buying 1.5x the plain amount${volScale < 1 ? `, cut to ${pct(volScale)} for volatility` : ""}.`;
    rejected.push({ option: "wait for a pullback", reason: "momentum strategy buys strength, not dips" });
  }
  const multBps = Math.round(clamp(mult * 10_000, p.minMultBps, p.maxMultBps));
  const amountIn = (base * BigInt(multBps)) / 10_000n;
  if (amountIn <= 0n) return { action: "hold", amountIn: 0n, multBps, why: "Holding: size rounds to zero.", rejected, signals };
  return { action: "buy", amountIn, multBps, why, rejected, signals };
}

// ---- Rules ------------------------------------------------------------------------------------------------------

export type Verdict = "pass" | "approval" | "refused";
export interface RuleResult { id: string; ok: boolean; detail: string }
export interface PolicyResult { verdict: Verdict; rules: RuleResult[] }

/**
 * FlowVault's own check, before anything is signed. The hard limit is separate and on-chain: the owner's Hedera
 * allowance to this agent's account. Even if this check were skipped, the network refuses a pull above it.
 */
export function checkPolicy(
  agent: Pick<Agent, "state" | "limits">,
  amountIn: bigint,
  ctx: { spentToday: bigint; allowanceLeft: bigint | null; quoteSlippageBps: number | null },
): PolicyResult {
  const l = agent.limits;
  const rules: RuleResult[] = [
    { id: "agent_active", ok: agent.state === "active", detail: `agent is ${agent.state}` },
    { id: "per_trade_max", ok: amountIn <= BigInt(l.perTradeMax), detail: `${amountIn} ≤ ${l.perTradeMax}` },
    { id: "daily_max", ok: ctx.spentToday + amountIn <= BigInt(l.dailyMax), detail: `${ctx.spentToday} + ${amountIn} ≤ ${l.dailyMax}` },
    { id: "allowance_known", ok: ctx.allowanceLeft !== null, detail: ctx.allowanceLeft === null ? "allowance unreadable" : `allowance ${ctx.allowanceLeft}` },
    { id: "within_allowance", ok: ctx.allowanceLeft !== null && amountIn <= ctx.allowanceLeft, detail: `${amountIn} ≤ ${ctx.allowanceLeft ?? "?"}` },
    { id: "slippage", ok: ctx.quoteSlippageBps !== null && ctx.quoteSlippageBps <= l.maxSlippageBps, detail: `${ctx.quoteSlippageBps ?? "no quote"} bps ≤ ${l.maxSlippageBps}` },
  ];
  if (rules.some((r) => !r.ok)) return { verdict: "refused", rules };
  const big = amountIn >= BigInt(l.approvalAbove);
  rules.push({ id: "approval_above", ok: !big, detail: big ? `${amountIn} ≥ ${l.approvalAbove}: needs your signature` : `${amountIn} < ${l.approvalAbove}` });
  return { verdict: big ? "approval" : "pass", rules };
}

// ---- Decision record (HCS) ---------------------------------------------------------------------------------------

export const RECORD_VERSION = "fv-agent/1";
export interface DecisionRecord {
  v: typeof RECORD_VERSION;
  type: "decision";
  agent: string;
  ens: string | null;
  seq: number;
  at: string;
  strategy: { kind: StrategyKind; gen: number; params: StrategyParams };
  inputs: { source: string; observedAt: string; price: number; cross: { source: string; price: number } | null };
  signals: Record<string, number>;
  proposal: { action: "buy" | "hold"; amountIn: string; multBps: number; benchIn: string; spend: string; target: string };
  policy: { verdict: Verdict | "n/a"; failed: string[] };
  why: string;
  rejected: { option: string; reason: string }[];
  model: { id: string; promptHash: string } | null;
  /** Data the agent paid for itself (x402 on Hedera) before deciding. */
  paid?: { scheme: "x402"; network: string; amount: string; txId: string; median: number; sources: { source: string; price: number }[] } | null;
}
export interface OutcomeRecord {
  v: typeof RECORD_VERSION;
  type: "outcome";
  agent: string;
  seq: number;
  /** sha256 of the decision record this settles. */
  decision: string;
  status: "filled" | "refused_by_network" | "failed" | "scheduled" | "expired" | "refused_by_policy";
  txIds: string[];
  amountIn: string;
  amountOut: string | null;
  refPrice: number;
  note?: string;
}
/** Fleet changes: an agent joins (spawned or created), is pruned, or is paused/resumed by the owner. */
export interface LifecycleRecord {
  v: typeof RECORD_VERSION;
  type: "lifecycle";
  agent: string;
  event: "created" | "spawned" | "pruned" | "paused" | "resumed";
  at: string;
  label: string;
  account: string | null;
  parent: string | null;
  strategy: { kind: StrategyKind; gen: number; params: StrategyParams };
  limits: AgentLimits;
  reason: string;
}
export type AgentRecord = DecisionRecord | OutcomeRecord | LifecycleRecord;

/** Canonical JSON: keys sorted, no whitespace. The hash a verifier recomputes from the HCS message. */
export function canonical(x: unknown): string {
  if (x === null || typeof x !== "object") return JSON.stringify(x);
  if (Array.isArray(x)) return "[" + x.map(canonical).join(",") + "]";
  const o = x as Record<string, unknown>;
  return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonical(o[k])).join(",") + "}";
}
export const recordHash = (r: AgentRecord) => bytesToHex(sha256(utf8ToBytes(canonical(r))));

export function decisionRecord(
  agent: Agent,
  seq: number,
  now: number,
  m: MarketView,
  p: Proposal,
  policy: PolicyResult | null,
  model: DecisionRecord["model"] = null,
): DecisionRecord {
  const last = m.candles[m.candles.length - 1];
  return {
    v: RECORD_VERSION,
    type: "decision",
    agent: agent.id,
    ens: agent.ensName ?? null,
    seq,
    at: new Date(now).toISOString(),
    strategy: { kind: agent.kind, gen: agent.generation, params: agent.params },
    inputs: {
      source: m.source,
      observedAt: new Date(m.observedAt).toISOString(),
      price: last?.close ?? 0,
      cross: m.crossCheck ? { source: m.crossCheck.source, price: m.crossCheck.price } : null,
    },
    signals: p.signals,
    proposal: { action: p.action, amountIn: p.amountIn.toString(), multBps: p.multBps, benchIn: agent.params.baseIn, spend: agent.spendToken, target: agent.targetToken },
    policy: policy ? { verdict: policy.verdict, failed: policy.rules.filter((r) => !r.ok).map((r) => r.id) } : { verdict: "n/a", failed: [] },
    why: p.why,
    rejected: p.rejected,
    model,
  };
}

function round(x: number) { return Math.round(x * 1e6) / 1e6; }
function fmt(x: number) { return "$" + x.toFixed(5); }
function pct(x: number) { return (x * 100).toFixed(1) + "%"; }
