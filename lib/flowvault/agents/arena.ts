// The Arena, pure. Scores each agent ONLY from its own HCS records (decisions and their settled outcomes), so
// anyone can recompute a score from the public topic. The benchmark is a plain DCA that buys the agent's base
// amount at every cycle the agent ran, at the same reference price. An agent "wins" by owning the target asset at
// a lower average cost than that benchmark. New agents show "not enough data" instead of a low score.
import { sha256 } from "@noble/hashes/sha2";
import { utf8ToBytes } from "@noble/hashes/utils";
import { recordHash, type Agent, type AgentRecord, type DecisionRecord, type OutcomeRecord, type StrategyParams } from "./core.ts";

export const MIN_CYCLES = 8;
export const MIN_FILLS = 4;
/** An agent is pruned only when this far (basis points) behind the leader, or behind the benchmark itself. */
export const PRUNE_GAP_BPS = 50;

export interface Score {
  status: "not_enough_data" | "scored";
  cycles: number;
  fills: number;
  refused: number;
  /** Spend-token base units actually spent / what the benchmark spent over the same cycles. */
  spent: string;
  benchSpent: string;
  /** Average cost (spend token per target unit, at reference prices). */
  avgCost: number | null;
  benchAvgCost: number | null;
  /** Positive = the agent bought cheaper than plain DCA. */
  edgeBps: number | null;
  /** Share of the benchmark's budget the agent actually deployed. */
  deployedPct: number | null;
  /** Decision hashes whose outcome is missing (still pending, or the log is incomplete). */
  unsettled: number;
}

export function score(records: AgentRecord[]): Score {
  const decisions = new Map<string, DecisionRecord>();
  const outcomes: OutcomeRecord[] = [];
  for (const r of records) {
    if (r.type === "decision") decisions.set(recordHash(r), r);
    else if (r.type === "outcome") outcomes.push(r);
  }
  const settled = new Set(outcomes.map((o) => o.decision));
  let spent = 0n, benchSpent = 0n, units = 0, benchUnits = 0, fills = 0, refused = 0, unsettled = 0;
  for (const [h, d] of decisions) {
    const price = d.inputs.price;
    if (!(price > 0)) continue; // a cycle with no price held, and the benchmark couldn't have bought either
    const bench = BigInt(d.proposal.benchIn);
    benchSpent += bench;
    benchUnits += Number(bench) / price;
    if (d.proposal.action === "buy" && d.policy.verdict !== "refused" && !settled.has(h)) unsettled++;
  }
  for (const o of outcomes) {
    const d = [...decisions.entries()].find(([h]) => h === o.decision)?.[1];
    if (!d) continue; // an outcome without its decision is ignored: the claim can't be checked
    if (o.status === "refused_by_network") refused++;
    if (o.status !== "filled") continue;
    const inAmt = BigInt(o.amountIn);
    spent += inAmt;
    units += Number(inAmt) / o.refPrice;
    fills++;
  }
  const cycles = [...decisions.values()].filter((d) => d.inputs.price > 0).length;
  const avgCost = units > 0 ? Number(spent) / units : null;
  const benchAvgCost = benchUnits > 0 ? Number(benchSpent) / benchUnits : null;
  const enough = cycles >= MIN_CYCLES && fills >= MIN_FILLS;
  return {
    status: enough ? "scored" : "not_enough_data",
    cycles,
    fills,
    refused,
    spent: spent.toString(),
    benchSpent: benchSpent.toString(),
    avgCost,
    benchAvgCost,
    edgeBps: enough && avgCost && benchAvgCost ? Math.round((benchAvgCost / avgCost - 1) * 10_000) : null,
    deployedPct: benchSpent > 0n ? Math.round((Number(spent) / Number(benchSpent)) * 1000) / 10 : null,
    unsettled,
  };
}

export interface Standing { agent: Agent; score: Score }

/** The weakest scored, active agent, if it is clearly behind the leader or behind plain DCA. Never the last one. */
export function pickPrune(fleet: Standing[]): { agent: Agent; reason: string } | null {
  const scored = fleet.filter((s) => s.agent.state === "active" && s.score.status === "scored" && s.score.edgeBps !== null);
  if (scored.length < 2) return null;
  scored.sort((a, b) => b.score.edgeBps! - a.score.edgeBps!);
  const best = scored[0], worst = scored[scored.length - 1];
  if (worst.score.edgeBps! < 0)
    return { agent: worst.agent, reason: `${worst.score.edgeBps} bps vs plain DCA: worse than doing nothing clever` };
  if (best.score.edgeBps! - worst.score.edgeBps! >= PRUNE_GAP_BPS)
    return { agent: worst.agent, reason: `${best.score.edgeBps! - worst.score.edgeBps!} bps behind ${best.agent.label}` };
  return null;
}

/** Deterministic random numbers from the parent's id and generation, so a spawn can be re-derived by anyone. */
function seeded(seed: string) {
  let n = 0;
  return () => {
    const h = sha256(utf8ToBytes(seed + ":" + n++));
    return ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  };
}

/** A new variant of the leader: same strategy, nudged parameters, limits inherited (never widened). */
export function spawnVariant(parent: Agent, id: string, label: string, now: number): Agent {
  const rnd = seeded(`${parent.id}:${parent.generation}`);
  const nudge = (x: number, frac: number) => x * (1 + ((rnd() % 2001) - 1000) / 1000 * frac);
  const p = parent.params;
  const params: StrategyParams = {
    ...p,
    maWindow: Math.max(4, Math.min(96, Math.round(nudge(p.maWindow, 0.3)))),
    dipPower: Math.max(0.5, Math.min(8, Math.round(nudge(p.dipPower, 0.4) * 100) / 100)),
    volCap: Math.max(0.002, Math.round(nudge(p.volCap, 0.3) * 1e5) / 1e5),
    ...(p.fastWindow ? { fastWindow: Math.max(2, Math.min(Math.round(nudge(p.fastWindow, 0.3)), Math.round(nudge(p.maWindow, 0.3)) - 1)) } : {}),
  };
  return {
    ...parent,
    id,
    label,
    params,
    state: "active",
    account: null,
    generation: parent.generation + 1,
    parentId: parent.id,
    createdAt: new Date(now).toISOString(),
    prunedAt: null,
    ensName: null,
  };
}
