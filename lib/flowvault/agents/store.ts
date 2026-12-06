// Agent fleet storage (D1). A local cache for the app; the HCS topic is the record of truth (Verify re-reads it).
//   fleets           one per owner Hedera account: its HCS topic and ENS parent
//   agents           one row per agent; the sealed key lives only here, never in a payload sent to the browser
//   agent_events     decisions, outcomes and lifecycle changes, with their HCS sequence numbers and transaction ids
//   agent_approvals  large moves waiting for the owner's signature (Hedera scheduled transactions)
//   hedera_bindings  which owner account a browser session has proven (signed message)
import { database } from "../store.ts";
import type { Agent, AgentRecord } from "./core.ts";

const TABLES = [
  "CREATE TABLE IF NOT EXISTS agent_fleets (owner TEXT PRIMARY KEY, topic_id TEXT NOT NULL, created_at INTEGER NOT NULL, payload TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL, next_run_at INTEGER, sealed_key TEXT, payload TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS agent_events (id TEXT PRIMARY KEY, owner TEXT NOT NULL, agent_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS agent_approvals (schedule_id TEXT PRIMARY KEY, owner TEXT NOT NULL, agent_id TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, payload TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS hedera_bindings (session_id TEXT PRIMARY KEY, account TEXT NOT NULL, bound_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS hedera_challenges (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, account TEXT NOT NULL, message TEXT NOT NULL, created_at INTEGER NOT NULL)",
];
let ready: Promise<D1Database> | null = null;
async function db() {
  ready ??= (async () => { const d = await database(); for (const t of TABLES) await d.prepare(t).run(); return d; })();
  try { return await ready; } catch (e) { ready = null; throw e; }
}

// ---- Fleets -----------------------------------------------------------------------------------------------------
export interface Fleet { owner: string; topicId: string; createdAt: string; ensParent: string | null; ensOwner: string | null; ensFleet?: { label: string; name: string; registry: string; txs: string[] } | null }
export async function fleetGet(owner: string): Promise<Fleet | null> {
  const r = await (await db()).prepare("SELECT payload FROM agent_fleets WHERE owner=?").bind(owner).first<{ payload: string }>();
  return r ? JSON.parse(r.payload) : null;
}
export async function fleetPut(f: Fleet) {
  await (await db()).prepare("INSERT INTO agent_fleets (owner, topic_id, created_at, payload) VALUES (?,?,?,?) ON CONFLICT(owner) DO UPDATE SET payload=excluded.payload")
    .bind(f.owner, f.topicId, Date.parse(f.createdAt), JSON.stringify(f)).run();
  return f;
}
export async function fleetByTopic(topic: string): Promise<Fleet | null> {
  const r = await (await db()).prepare("SELECT payload FROM agent_fleets WHERE topic_id=?").bind(topic).first<{ payload: string }>();
  return r ? JSON.parse(r.payload) : null;
}
export async function fleetsAll(): Promise<Fleet[]> {
  const r = await (await db()).prepare("SELECT payload FROM agent_fleets ORDER BY created_at").all<{ payload: string }>();
  return r.results.map((x) => JSON.parse(x.payload));
}

// ---- Agents -----------------------------------------------------------------------------------------------------
export type StoredAgent = Agent & { venue?: "hedera" | "uniswap-sepolia"; ownerEvm?: string | null; evm?: string | null; identity?: { agentId: string; txHash: string; registry: string; uri?: string } | null; identityTries?: number; ens?: { name: string; resolver: string; txs: string[]; scoreSet?: string | null; syncedAt?: string; syncTx?: string } | null; cycleMin: number; nextRunAt: string | null; lastRunAt: string | null; seq: number };
export async function agentList(owner: string): Promise<StoredAgent[]> {
  const r = await (await db()).prepare("SELECT payload FROM agents WHERE owner=? ORDER BY rowid").bind(owner).all<{ payload: string }>();
  return r.results.map((x) => JSON.parse(x.payload));
}
export async function agentGet(id: string): Promise<StoredAgent | null> {
  const r = await (await db()).prepare("SELECT payload FROM agents WHERE id=?").bind(id).first<{ payload: string }>();
  return r ? JSON.parse(r.payload) : null;
}
export async function agentSealedKey(id: string): Promise<string | null> {
  const r = await (await db()).prepare("SELECT sealed_key FROM agents WHERE id=?").bind(id).first<{ sealed_key: string | null }>();
  return r?.sealed_key ?? null;
}
export async function agentPut(a: StoredAgent, sealedKey?: string) {
  const d = await db();
  const next = a.state === "active" && a.nextRunAt ? Date.parse(a.nextRunAt) : null;
  if (sealedKey !== undefined)
    await d.prepare("INSERT INTO agents (id, owner, state, next_run_at, sealed_key, payload) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state, next_run_at=excluded.next_run_at, sealed_key=excluded.sealed_key, payload=excluded.payload")
      .bind(a.id, a.owner, a.state, next, sealedKey, JSON.stringify(a)).run();
  else
    await d.prepare("UPDATE agents SET state=?, next_run_at=?, payload=? WHERE id=?").bind(a.state, next, JSON.stringify(a), a.id).run();
  return a;
}
/** Claims a due agent for one cycle (compare-and-set on next_run_at), so the cron and a click never both run it. */
export async function agentClaim(id: string, expectedNext: number | null, until: number) {
  const r = await (await db()).prepare("UPDATE agents SET next_run_at=? WHERE id=? AND state='active' AND next_run_at IS ?").bind(until, id, expectedNext).run();
  return (r.meta?.changes ?? 0) === 1;
}
export async function agentsDue(now: number, limit = 20) {
  const r = await (await db()).prepare("SELECT id, next_run_at FROM agents WHERE state='active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at LIMIT ?").bind(now, limit).all<{ id: string; next_run_at: number }>();
  return r.results;
}

// ---- Events -----------------------------------------------------------------------------------------------------
export interface AgentEvent {
  id: string;
  agentId: string;
  at: string;
  kind: AgentRecord["type"] | "approval" | "error";
  record?: AgentRecord;
  hash?: string;
  hcs?: { seq: number | null; txId: string } | null;
  txIds?: string[];
  note?: string;
}
export async function eventAdd(owner: string, e: AgentEvent) {
  await (await db()).prepare("INSERT INTO agent_events (id, owner, agent_id, at, kind, payload) VALUES (?,?,?,?,?,?)").bind(e.id, owner, e.agentId, Date.parse(e.at), e.kind, JSON.stringify(e)).run();
  return e;
}
export async function eventList(owner: string, opts: { agentId?: string; limit?: number } = {}): Promise<AgentEvent[]> {
  const d = await db();
  const r = opts.agentId
    ? await d.prepare("SELECT payload FROM agent_events WHERE owner=? AND agent_id=? ORDER BY at DESC LIMIT ?").bind(owner, opts.agentId, opts.limit ?? 100).all<{ payload: string }>()
    : await d.prepare("SELECT payload FROM agent_events WHERE owner=? ORDER BY at DESC LIMIT ?").bind(owner, opts.limit ?? 100).all<{ payload: string }>();
  return r.results.map((x) => JSON.parse(x.payload));
}
/** Spend-token amount this agent pulled or scheduled since UTC midnight (the daily limit). */
export async function spentSince(owner: string, agentId: string, since: number): Promise<bigint> {
  const r = await (await db()).prepare("SELECT payload FROM agent_events WHERE owner=? AND agent_id=? AND kind='outcome' AND at>=?").bind(owner, agentId, since).all<{ payload: string }>();
  let n = 0n;
  for (const x of r.results) {
    const e = JSON.parse(x.payload) as AgentEvent;
    if (e.record?.type === "outcome" && (e.record.status === "filled" || e.record.status === "scheduled")) n += BigInt(e.record.amountIn);
  }
  return n;
}

// ---- Approvals (scheduled transactions) -------------------------------------------------------------------------
export interface Approval {
  /** A Hedera schedule id, or "transfer:<uuid>" when the owner approves by sending the amount from MetaMask. */
  scheduleId: string;
  mode: "schedule" | "transfer";
  /** Where a transfer approval is sent: Hedera (default) or Sepolia (Uniswap agents). */
  chain?: "hedera" | "sepolia";
  /** The agent's EVM address, where a transfer approval is sent. */
  agentEvm?: string | null;
  agentId: string;
  owner: string;
  amount: string;
  token: string;
  decisionHash: string;
  refPrice: number;
  maxSlippageBps: number;
  status: "pending" | "executed" | "swapped" | "expired" | "failed";
  createdAt: string;
  txId: string;
  note?: string;
}
export async function approvalPut(a: Approval) {
  await (await db()).prepare("INSERT INTO agent_approvals (schedule_id, owner, agent_id, status, created_at, payload) VALUES (?,?,?,?,?,?) ON CONFLICT(schedule_id) DO UPDATE SET status=excluded.status, payload=excluded.payload")
    .bind(a.scheduleId, a.owner, a.agentId, a.status, Date.parse(a.createdAt), JSON.stringify(a)).run();
  return a;
}
export async function approvalList(owner: string, statuses?: Approval["status"][]): Promise<Approval[]> {
  const r = await (await db()).prepare("SELECT payload FROM agent_approvals WHERE owner=? ORDER BY created_at DESC LIMIT 50").bind(owner).all<{ payload: string }>();
  const all = r.results.map((x) => JSON.parse(x.payload) as Approval);
  return statuses ? all.filter((a) => statuses.includes(a.status)) : all;
}

// ---- Owner sessions ---------------------------------------------------------------------------------------------
const BIND_TTL = 7 * 864e5;
export async function challengeAdd(sessionId: string, account: string, message: string) {
  const id = crypto.randomUUID();
  await (await db()).prepare("INSERT INTO hedera_challenges (id, session_id, account, message, created_at) VALUES (?,?,?,?,?)").bind(id, sessionId, account, message, Date.now()).run();
  return id;
}
export async function challengeTake(id: string, sessionId: string) {
  const d = await db();
  const r = await d.prepare("SELECT account, message, created_at FROM hedera_challenges WHERE id=? AND session_id=?").bind(id, sessionId).first<{ account: string; message: string; created_at: number }>();
  await d.prepare("DELETE FROM hedera_challenges WHERE id=?").bind(id).run();
  return r && Date.now() - r.created_at < 10 * 60_000 ? r : null;
}
export async function bindOwner(sessionId: string, account: string) {
  await (await db()).prepare("INSERT OR REPLACE INTO hedera_bindings (session_id, account, bound_at) VALUES (?,?,?)").bind(sessionId, account, Date.now()).run();
}
export async function boundOwner(sessionId: string): Promise<string | null> {
  const r = await (await db()).prepare("SELECT account, bound_at FROM hedera_bindings WHERE session_id=?").bind(sessionId).first<{ account: string; bound_at: number }>();
  return r && Date.now() - r.bound_at < BIND_TTL ? r.account : null;
}
export async function unbindOwner(sessionId: string) {
  await (await db()).prepare("DELETE FROM hedera_bindings WHERE session_id=?").bind(sessionId).run();
}
