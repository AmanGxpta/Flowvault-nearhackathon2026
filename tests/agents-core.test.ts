import test from "node:test";
import assert from "node:assert/strict";
import { canonical, checkPolicy, decide, decisionRecord, recordHash, type Agent, type AgentRecord, type MarketView, type OutcomeRecord, type Proposal } from "../lib/flowvault/agents/core.ts";
import { MIN_CYCLES, pickPrune, score, spawnVariant } from "../lib/flowvault/agents/arena.ts";

const NOW = Date.parse("2026-12-05T10:00:00Z");
const HALF_HOUR = 30 * 60_000;
function market(closes: number[], opts: Partial<MarketView> = {}): MarketView {
  const candles = closes.map((close, i) => ({ t: NOW - (closes.length - 1 - i) * HALF_HOUR, close }));
  return { candles, crossCheck: null, source: "coinbase:HBAR-USD:30m", observedAt: NOW, ...opts };
}
function agent(over: Partial<Agent> = {}): Agent {
  return {
    id: "a1", label: "dca", kind: "smart_dca", state: "active", owner: "0.0.100", account: "0.0.200",
    spendToken: "0.0.5449", targetToken: "HBAR", generation: 0, parentId: null, createdAt: new Date(NOW).toISOString(),
    params: { baseIn: "1000000", maWindow: 8, dipPower: 3, minMultBps: 2500, maxMultBps: 30000, volCap: 0.02 },
    limits: { perTradeMax: "3000000", dailyMax: "20000000", approvalAbove: "2500000", maxSlippageBps: 100 },
    ...over,
  };
}
const flat = Array(9).fill(0.05);

const calmCap = (over: Partial<Agent> = {}) => agent({ ...over, params: { ...agent().params, volCap: 1 } });

test("smart DCA buys the plain amount on a flat market, more below its average, less above", () => {
  assert.equal(decide(agent(), market(flat), NOW).amountIn, 1_000_000n);
  const dip = decide(calmCap(), market([...flat.slice(0, 8), 0.045]), NOW);
  assert.equal(dip.action, "buy");
  assert.ok(dip.amountIn > 1_000_000n, `dip buys more: ${dip.amountIn}`);
  assert.match(dip.why, /below/);
  const pump = decide(calmCap(), market([...flat.slice(0, 8), 0.056]), NOW);
  assert.ok(pump.amountIn < 1_000_000n && pump.amountIn > 0n, `pump buys less: ${pump.amountIn}`);
});

test("size is capped by the multiplier bounds and cut when volatility is above the cap", () => {
  assert.equal(decide(calmCap(), market([...flat.slice(0, 8), 0.02]), NOW).multBps, 30000);
  // The same crash with the volatility cap on: a falling knife is bought smaller, not bigger.
  assert.ok(decide(agent(), market([...flat.slice(0, 8), 0.02]), NOW).multBps < 30000);
  const choppy = [0.05, 0.056, 0.047, 0.057, 0.046, 0.058, 0.045, 0.057, 0.05];
  const calm = decide(agent({ params: { ...agent().params, volCap: 1 } }), market(choppy), NOW);
  const capped = decide(agent(), market(choppy), NOW);
  assert.ok(capped.amountIn < calm.amountIn, "volatility cut applies");
  assert.ok(capped.signals.volScale < 1);
});

test("an agent holds on stale, short or disagreeing data instead of trading", () => {
  assert.match(decide(agent(), market(flat.slice(0, 5)), NOW).why, /need 9/);
  const stale = market(flat);
  stale.candles = stale.candles.map((c) => ({ ...c, t: c.t - 3 * 3600_000 }));
  assert.match(decide(agent(), stale, NOW).why, /min old/);
  const split = decide(agent(), market(flat, { crossCheck: { price: 0.06, source: "saucerswap", at: NOW } }), NOW);
  assert.equal(split.action, "hold");
  assert.match(split.why, /disagree/);
});

test("momentum buys only in a confirmed uptrend", () => {
  const m = agent({ kind: "momentum", params: { ...agent().params, fastWindow: 3 } });
  assert.equal(decide(m, market(flat), NOW).action, "hold");
  const up = decide(m, market([0.045, 0.046, 0.047, 0.048, 0.049, 0.05, 0.051, 0.052, 0.054]), NOW);
  assert.equal(up.action, "buy");
  assert.equal(up.amountIn, 1_500_000n);
});

test("policy: passes small trades, sends large ones for approval, refuses anything over a limit or unreadable", () => {
  const ctx = { spentToday: 0n, allowanceLeft: 10_000_000n, quoteSlippageBps: 20 };
  assert.equal(checkPolicy(agent(), 1_000_000n, ctx).verdict, "pass");
  assert.equal(checkPolicy(agent(), 2_600_000n, ctx).verdict, "approval");
  const over = checkPolicy(agent(), 3_500_000n, ctx);
  assert.equal(over.verdict, "refused");
  assert.deepEqual(over.rules.filter((r) => !r.ok).map((r) => r.id), ["per_trade_max"]);
  assert.equal(checkPolicy(agent(), 1_000_000n, { ...ctx, spentToday: 19_500_000n }).verdict, "refused");
  assert.equal(checkPolicy(agent(), 1_000_000n, { ...ctx, allowanceLeft: null }).verdict, "refused");
  assert.equal(checkPolicy(agent(), 1_000_000n, { ...ctx, allowanceLeft: 500_000n }).verdict, "refused");
  assert.equal(checkPolicy(agent(), 1_000_000n, { ...ctx, quoteSlippageBps: 250 }).verdict, "refused");
  assert.equal(checkPolicy(agent({ state: "pruned" }), 1_000_000n, ctx).verdict, "refused");
});

test("the record hash is canonical: key order doesn't change it, content does", () => {
  assert.equal(canonical({ b: 1, a: [1, { d: 2, c: 3 }] }), '{"a":[1,{"c":3,"d":2}],"b":1}');
  const a = agent();
  const p = decide(a, market(flat), NOW);
  const r = decisionRecord(a, 1, NOW, market(flat), p, checkPolicy(a, p.amountIn, { spentToday: 0n, allowanceLeft: 9_000_000n, quoteSlippageBps: 10 }));
  const shuffled = Object.fromEntries(Object.entries(r).reverse()) as typeof r;
  assert.equal(recordHash(shuffled), recordHash(r));
  assert.notEqual(recordHash({ ...r, seq: 2 }), recordHash(r));
  assert.ok(new TextEncoder().encode(JSON.stringify(r)).length < 2048, "fits in two HCS chunks");
});

/** Builds an agent's HCS log: one decision per price, filled at that price for the given amount. */
function log(a: Agent, prices: number[], amount: (price: number, i: number) => bigint) {
  const recs: AgentRecord[] = [];
  prices.forEach((price, i) => {
    const m = market([...flat.slice(0, 8), price]);
    const amountIn = amount(price, i);
    const p: Proposal = { action: amountIn > 0n ? "buy" : "hold", amountIn, multBps: 0, why: "", rejected: [], signals: {} };
    const d = decisionRecord(a, i + 1, NOW + i * HALF_HOUR, m, p, { verdict: "pass", rules: [] });
    recs.push(d);
    if (amountIn > 0n) recs.push({ v: "fv-agent/1", type: "outcome", agent: a.id, seq: i + 1, decision: recordHash(d), status: "filled", txIds: ["0.0.200@1"], amountIn: amountIn.toString(), amountOut: "1", refPrice: price } satisfies OutcomeRecord);
  });
  return recs;
}
const prices = [0.05, 0.045, 0.055, 0.04, 0.06, 0.05, 0.045, 0.055, 0.05, 0.048];

test("arena: plain DCA scores 0 bps; buying more when cheap scores positive; too few cycles is 'not enough data'", () => {
  const plain = score(log(agent(), prices, () => 1_000_000n));
  assert.equal(plain.status, "scored");
  assert.equal(plain.edgeBps, 0);
  assert.equal(plain.deployedPct, 100);
  const smart = score(log(agent(), prices, (p) => (p < 0.05 ? 2_000_000n : 500_000n)));
  assert.ok(smart.edgeBps! > 0, `smart edge ${smart.edgeBps}`);
  const dumb = score(log(agent(), prices, (p) => (p > 0.05 ? 2_000_000n : 500_000n)));
  assert.ok(dumb.edgeBps! < 0);
  const young = score(log(agent(), prices.slice(0, MIN_CYCLES - 1), () => 1_000_000n));
  assert.equal(young.status, "not_enough_data");
  assert.equal(young.edgeBps, null);
});

test("arena: an outcome whose decision isn't in the log doesn't count", () => {
  const recs = log(agent(), prices, () => 1_000_000n);
  const forged: OutcomeRecord = { v: "fv-agent/1", type: "outcome", agent: "a1", seq: 99, decision: "00".repeat(32), status: "filled", txIds: [], amountIn: "50000000", amountOut: "1", refPrice: 0.001 };
  assert.equal(score([...recs, forged]).edgeBps, 0);
});

test("arena: prunes the laggard, never the last agent; spawns a deterministic variant with the same limits", () => {
  const good = { agent: agent({ id: "g", label: "dca" }), score: score(log(agent(), prices, (p) => (p < 0.05 ? 2_000_000n : 500_000n))) };
  const bad = { agent: agent({ id: "b", label: "momo", kind: "momentum" }), score: score(log(agent(), prices, (p) => (p > 0.05 ? 2_000_000n : 500_000n))) };
  assert.equal(pickPrune([good, bad])?.agent.id, "b");
  assert.equal(pickPrune([good]), null);
  const child = spawnVariant(good.agent, "c1", "dca-2", NOW);
  assert.deepEqual(child, spawnVariant(good.agent, "c1", "dca-2", NOW));
  assert.equal(child.generation, 1);
  assert.equal(child.parentId, "g");
  assert.deepEqual(child.limits, good.agent.limits);
  assert.notDeepEqual(child.params, good.agent.params);
  assert.equal(child.account, null);
});
