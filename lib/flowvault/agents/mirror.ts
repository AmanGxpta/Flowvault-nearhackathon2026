// Public, key-free reads of Hedera testnet through the mirror node. Light enough for the browser (no SDK), so the
// Verify page can re-read an agent's record and recompute everything itself.
import type { AgentRecord } from "./core.ts";

export const MIRROR = "https://testnet.mirrornode.hedera.com";
export const HASHSCAN = "https://hashscan.io/testnet";
export const txUrl = (txId: string) => `${HASHSCAN}/transaction/${encodeURIComponent(txId)}`;
export const topicUrl = (topic: string) => `${HASHSCAN}/topic/${topic}`;
export const accountUrl = (id: string) => `${HASHSCAN}/account/${id}`;
/** "0.0.5@1712345678.000000001" → mirror form "0.0.5-1712345678-000000001". */
export function mirrorTxId(txId: string) {
  const [acct, ts] = txId.split("@");
  return `${acct}-${ts.replace(".", "-")}`;
}

export async function mirror<T = any>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(MIRROR + path, { ...init, headers: { accept: "application/json", ...(init?.headers ?? {}) } });
  if (!r.ok) throw new Error(`Mirror node ${r.status} on ${path.split("?")[0]}`);
  return (await r.json()) as T;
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

