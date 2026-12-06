// Agent fleet API. GET → the signed-in owner's fleet: agents (no keys), Arena scores from HCS, recent events,
// pending approvals and links. POST op=create | run | pause | resume | arena | settle. Every op needs the owner's
// Hedera sign-in (see ./auth). Agents only ever spend what the owner's on-chain allowance lets them.
import { z } from "zod";
import { session, mutation, json, failure } from "@/lib/flowvault/store";
import { boundOwner, eventList, eventAdd, approvalList, agentGet, agentPut } from "@/lib/flowvault/agents/store";
import { createAgent, nameFleet, PRESETS, runArena, runCycle, setState, settleApprovals, standings } from "@/lib/flowvault/agents/runner";
import * as ENS from "@/lib/flowvault/agents/ens";
import * as U from "@/lib/flowvault/agents/uniswap";
import * as H from "@/lib/flowvault/agents/hedera";

const MAX_ACTIVE = 6;
const limits = z.object({
  perTradeMax: z.string().regex(/^\d{1,15}$/).optional(),
  dailyMax: z.string().regex(/^\d{1,15}$/).optional(),
  approvalAbove: z.string().regex(/^\d{1,15}$/).optional(),
  maxSlippageBps: z.number().int().min(1).max(1000).optional(),
}).strict();
const body = z.discriminatedUnion("op", [
  z.object({ op: z.literal("create"), kind: z.enum(["smart_dca", "momentum"]), venue: z.enum(["hedera", "uniswap-sepolia"]).optional(), label: z.string().max(24).optional(), baseIn: z.string().regex(/^\d{1,12}$/).optional(), limits: limits.optional(), cycleMin: z.number().int().min(5).max(1440).optional() }).strict(),
  z.object({ op: z.enum(["run", "pause", "resume"]), id: z.string().uuid() }).strict(),
  z.object({ op: z.literal("cadence"), id: z.string().uuid(), cycleMin: z.number().int().min(5).max(1440) }).strict(),
  z.object({ op: z.enum(["arena", "settle", "faucet", "ens_prepare"]) }).strict(),
  z.object({ op: z.literal("ens_fleet"), label: z.string().min(3).max(32).regex(/^[a-z0-9-]+$/) }).strict(),
]);

async function owner(r: Request) {
  const s = await session(r);
  const o = await boundOwner(s.sessionId);
  return { s, owner: o };
}

export async function GET(r: Request) {
  try {
    const { s, owner: o } = await owner(r);
    if (!o) return json({ owner: null, presets: PRESETS }, s.cookie);
    const [{ fleet, standings: st }, events, approvals, usdc, hbar, ens] = await Promise.all([
      standings(o),
      eventList(o, { limit: 120 }),
      approvalList(o),
      H.tokenBalance(o, H.TESTNET_USDC).catch(() => null),
      H.hbarBalance(o).catch(() => null),
      ENS.parentStatus().catch((e) => ({ error: (e as Error).message })),
    ]);
    const allowances = await Promise.all(st.map((x) =>
      x.agent.venue === "uniswap-sepolia"
        ? (x.agent.ownerEvm && x.agent.evm ? U.allowance(x.agent.ownerEvm as `0x${string}`, x.agent.evm as `0x${string}`, x.agent.spendToken as `0x${string}`).catch(() => null) : null)
        : x.agent.account ? H.tokenAllowance(o, x.agent.account, x.agent.spendToken).catch(() => null) : null));
    const ownerEvm = st.find((x) => x.agent.ownerEvm)?.agent.ownerEvm ?? (await H.accountInfo(o).then((x) => x.evm).catch(() => null));
    const sepoliaUsdc = ownerEvm && !/^0x0{24}/.test(ownerEvm) ? await U.balance(ownerEvm as `0x${string}`).catch(() => null) : null;
    return json({
      owner: o,
      network: H.NETWORK,
      balances: { usdc: usdc?.toString() ?? null, hbar: hbar?.toString() ?? null, usdcToken: H.TESTNET_USDC, sepoliaUsdc: sepoliaUsdc?.toString() ?? null, sepoliaUsdcToken: U.SEPOLIA_USDC, ownerEvm },
      fleet: fleet ? { ...fleet, topicUrl: H.topicUrl(fleet.topicId) } : null,
      agents: st.map((x, i) => ({ ...x.agent, score: x.score, allowance: allowances[i]?.toString() ?? null, accountUrl: x.agent.account ? H.accountUrl(x.agent.account) : null })),
      events,
      approvals,
      presets: PRESETS,
      router: H.SAUCER_V1_ROUTER,
      ens,
    }, s.cookie);
  } catch (e) {
    return failure(e);
  }
}

export async function POST(r: Request) {
  try {
    mutation(r);
    const { s, owner: o } = await owner(r);
    if (!o) throw new Error("Sign in with your Hedera wallet first.");
    const b = body.parse(await r.json());
    if (b.op === "create") {
      const { standings: st } = await standings(o);
      if (st.filter((x) => x.agent.state === "active").length >= MAX_ACTIVE) throw new Error(`A fleet can have ${MAX_ACTIVE} active agents.`);
      const a = await createAgent(o, { kind: b.kind, venue: b.venue, label: b.label ?? (b.venue === "uniswap-sepolia" ? (b.kind === "smart_dca" ? "uni-dca" : "uni-momentum") : undefined), params: b.baseIn ? { baseIn: b.baseIn } : undefined, limits: b.limits, cycleMin: b.cycleMin });
      return json({ agent: a }, s.cookie);
    }
    if (b.op === "run") {
      const st = await standings(o);
      if (!st.standings.some((x) => x.agent.id === b.id)) throw new Error("No such agent.");
      return json({ result: await runCycle(b.id, { force: true }) }, s.cookie);
    }
    if (b.op === "cadence") {
      const a = await agentGet(b.id);
      if (!a || a.owner !== o) throw new Error("No such agent.");
      const next = { ...a, cycleMin: b.cycleMin, nextRunAt: a.state === "active" ? new Date(Math.min(Date.parse(a.nextRunAt ?? new Date().toISOString()), Date.now() + b.cycleMin * 60_000)).toISOString() : a.nextRunAt };
      await agentPut(next);
      return json({ agent: next }, s.cookie);
    }
    if (b.op === "pause" || b.op === "resume") return json({ agent: await setState(o, b.id, b.op === "pause" ? "paused" : "active") }, s.cookie);
    if (b.op === "arena") return json({ arena: await runArena(o) }, s.cookie);
    if (b.op === "ens_prepare") return json({ registry: await ENS.deployParentRegistry() }, s.cookie);
    if (b.op === "ens_fleet") {
      const evm = await H.accountInfo(o).then((x) => x.evm).catch(() => null);
      return json(await nameFleet(o, b.label, evm && /^0x[0-9a-f]{40}$/i.test(evm) && !/^0x0{24}/.test(evm) ? (evm as `0x${string}`) : null), s.cookie);
    }
    if (b.op === "faucet") {
      // Testnet only: 25 HBAR of test USDC from the operator, at most once every 6 hours per owner.
      const last = (await eventList(o, { agentId: "faucet", limit: 1 }))[0];
      if (last && Date.now() - Date.parse(last.at) < 6 * 3600_000) throw new Error("Test USDC was sent less than 6 hours ago.");
      const f = await H.faucetUsdc(o, 25n * 10n ** 8n);
      if (f.status !== "SUCCESS") throw new Error(`The test USDC swap failed (${f.status}).`);
      await eventAdd(o, { id: crypto.randomUUID(), agentId: "faucet", at: new Date().toISOString(), kind: "approval", txIds: [f.txId], note: "test USDC from the FlowVault testnet faucet" });
      return json({ txId: f.txId, url: H.txUrl(f.txId) }, s.cookie);
    }
    return json({ settled: await settleApprovals(o) }, s.cookie);
  } catch (e) {
    return failure(e);
  }
}
