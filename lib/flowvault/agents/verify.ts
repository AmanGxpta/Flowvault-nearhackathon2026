// Verify an agent fleet from public data only: the HCS topic and the mirror node. No FlowVault server involved.
// For every agent it checks, and reports each check as pass or fail:
//   1. decision-first   every trade transaction reached consensus AFTER the decision that justified it
//   2. linked           every outcome names the hash of a decision that is on the topic (recomputed here)
//   3. single-writer    every message was paid for by the topic's one submitter (the operator), so nobody else wrote in
//   4. score            the Arena score recomputed from the records, the same way the app does it
import { recordHash, type AgentRecord, type DecisionRecord, type LifecycleRecord, type OutcomeRecord } from "./core.ts";
import { score, type Score } from "./arena.ts";
import { mirror, mirrorTxId, readTopic, txUrl, type TopicMessage } from "./mirror.ts";

export interface Check { id: "decision_first" | "linked" | "single_writer"; ok: boolean; detail: string }
export interface AgentVerification {
  agent: string;
  label: string | null;
  account: string | null;
  state: LifecycleRecord["event"] | null;
  decisions: number;
  outcomes: number;
  score: Score;
  checks: Check[];
  trades: { decisionSeq: number; decisionAt: string; why: string; status: OutcomeRecord["status"]; amountIn: string; amountOut: string | null; txs: { id: string; url: string; at: string | null; afterDecision: boolean | null }[] }[];
}
export interface FleetVerification { topic: string; messages: number; writers: string[]; agents: AgentVerification[]; checkedAt: string }

/** Consensus time of a transaction: Hedera ids from the mirror node, 0x hashes (Uniswap on Sepolia) from the block. */
export async function consensusAt(txId: string): Promise<string | null> {
  if (/^0x[0-9a-fA-F]{64}$/.test(txId)) return sepoliaTime(txId);
  try {
    const r = await mirror(`/api/v1/transactions/${mirrorTxId(txId)}`);
    return r.transactions?.[0]?.consensus_timestamp ?? null;
  } catch {
    return null;
  }
}

async function sepoliaTime(hash: string): Promise<string | null> {
  const call = async (method: string, params: unknown[]): Promise<any> => ((await (await fetch("https://ethereum-sepolia-rpc.publicnode.com", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as any).result;
  try {
    const r = await call("eth_getTransactionReceipt", [hash]);
    if (!r?.blockNumber) return null;
    const b = await call("eth_getBlockByNumber", [r.blockNumber, false]);
    return `${BigInt(b.timestamp)}.000000000`;
  } catch {
    return null;
  }
}
export const isSepoliaTx = (id: string) => /^0x[0-9a-fA-F]{64}$/.test(id);

const later = (a: string, b: string) => {
  const [as, an] = a.split("."), [bs, bn] = b.split(".");
  return BigInt(as) * 1_000_000_000n + BigInt((an ?? "0").padEnd(9, "0")) > BigInt(bs) * 1_000_000_000n + BigInt((bn ?? "0").padEnd(9, "0"));
};

export async function verifyMessages(topic: string, msgs: TopicMessage[], txTime: (txId: string) => Promise<string | null> = consensusAt, maxTxLookups = 120): Promise<FleetVerification> {
  const writers = [...new Set(msgs.map((m) => m.payer))];
  const byAgent = new Map<string, { m: TopicMessage; r: AgentRecord }[]>();
  for (const m of msgs) if (m.record?.agent) (byAgent.get(m.record.agent) ?? byAgent.set(m.record.agent, []).get(m.record.agent)!).push({ m, r: m.record });
  let lookups = 0;
  const agents: AgentVerification[] = [];
  for (const [agent, rows] of byAgent) {
    const decisions = new Map<string, { m: TopicMessage; r: DecisionRecord }>();
    const life = rows.filter((x) => x.r.type === "lifecycle").map((x) => x.r as LifecycleRecord);
    for (const x of rows) if (x.r.type === "decision") decisions.set(recordHash(x.r), { m: x.m, r: x.r });
    const outs = rows.filter((x) => x.r.type === "outcome") as { m: TopicMessage; r: OutcomeRecord }[];
    let unlinked = 0, early = 0, unknownTime = 0;
    const trades: AgentVerification["trades"] = [];
    for (const o of outs) {
      const d = decisions.get(o.r.decision);
      if (!d || d.m.seq > o.m.seq) { unlinked++; continue; }
      const txs = [];
      for (const id of o.r.txIds) {
        const at = lookups++ < maxTxLookups ? await txTime(id) : null;
        const after = at ? later(at, d.m.consensusAt) : null;
        if (after === false) early++;
        if (after === null) unknownTime++;
        txs.push({ id, url: isSepoliaTx(id) ? `https://sepolia.etherscan.io/tx/${id}` : txUrl(id), at, afterDecision: after });
      }
      trades.push({ decisionSeq: d.m.seq, decisionAt: d.m.consensusAt, why: d.r.why, status: o.r.status, amountIn: o.r.amountIn, amountOut: o.r.amountOut, txs });
    }
    const lastLife = life[life.length - 1] ?? null;
    agents.push({
      agent,
      label: lastLife?.label ?? null,
      account: lastLife?.account ?? null,
      state: lastLife?.event ?? null,
      decisions: decisions.size,
      outcomes: outs.length,
      score: score(rows.map((x) => x.r)),
      checks: [
        { id: "decision_first", ok: early === 0, detail: early ? `${early} transaction(s) reached consensus before their decision` : `every checked transaction came after its decision${unknownTime ? ` (${unknownTime} not checked)` : ""}` },
        { id: "linked", ok: unlinked === 0, detail: unlinked ? `${unlinked} outcome(s) don't match a decision on the topic` : `all ${outs.length} outcomes match a decision hash` },
        { id: "single_writer", ok: writers.length === 1, detail: writers.length === 1 ? `one writer: ${writers[0]}` : `several writers: ${writers.join(", ")}` },
      ],
      trades: trades.reverse(),
    });
  }
  return { topic, messages: msgs.length, writers, agents, checkedAt: new Date().toISOString() };
}

export async function verifyTopic(topic: string) {
  if (!/^0\.0\.\d{1,12}$/.test(topic)) throw new Error("Give a Hedera topic id like 0.0.12345.");
  return verifyMessages(topic, await readTopic(topic, 3000));
}
