import test from "node:test";
import assert from "node:assert/strict";
import { PrivateKey } from "@hiero-ledger/sdk";
import { prefixed, verifyWith, signaturesFrom, challengeText } from "../lib/flowvault/agents/owner-auth.ts";
import { verifyMessages } from "../lib/flowvault/agents/verify.ts";
import { canonical, recordHash, type DecisionRecord, type OutcomeRecord } from "../lib/flowvault/agents/core.ts";
import type { TopicMessage } from "../lib/flowvault/agents/mirror.ts";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

test("owner sign-in accepts the account's own signature over the prefixed message, ed25519 and ECDSA", () => {
  const msg = challengeText("0.0.1234", "nonce-1", Date.parse("2026-12-05T00:00:00Z"));
  for (const key of [PrivateKey.generateED25519(), PrivateKey.generateECDSA()]) {
    const sig = key.sign(new TextEncoder().encode(prefixed(msg)));
    assert.ok(verifyWith(key.publicKey, msg, hex(sig)), "hex signature");
    assert.ok(verifyWith(key.publicKey, msg, Buffer.from(sig).toString("base64")), "base64 signature");
  }
});

test("owner sign-in refuses another key's signature and a signature over a different message", () => {
  const msg = challengeText("0.0.1234", "nonce-2", Date.now());
  const mine = PrivateKey.generateED25519(), other = PrivateKey.generateED25519();
  assert.equal(verifyWith(mine.publicKey, msg, hex(other.sign(new TextEncoder().encode(prefixed(msg))))), false);
  assert.equal(verifyWith(mine.publicKey, msg, hex(mine.sign(new TextEncoder().encode(prefixed(msg + "x"))))), false);
  assert.deepEqual(signaturesFrom("not a signature!"), []);
});

function decision(seq: number, agent = "a1"): DecisionRecord {
  return {
    v: "fv-agent/1", type: "decision", agent, ens: null, seq, at: "2026-12-05T00:00:00.000Z",
    strategy: { kind: "smart_dca", gen: 0, params: { baseIn: "1000000", maWindow: 8, dipPower: 3, minMultBps: 2500, maxMultBps: 30000, volCap: 0.02 } },
    inputs: { source: "test", observedAt: "2026-12-05T00:00:00.000Z", price: 0.05, cross: null },
    signals: {}, proposal: { action: "buy", amountIn: "1000000", multBps: 10000, benchIn: "1000000", spend: "0.0.5449", target: "HBAR" },
    policy: { verdict: "pass", failed: [] }, why: "test", rejected: [], model: null,
  };
}
const outcome = (d: DecisionRecord, seq: number, txIds: string[]): OutcomeRecord => ({ v: "fv-agent/1", type: "outcome", agent: d.agent, seq, decision: recordHash(d), status: "filled", txIds, amountIn: "1000000", amountOut: "40000000", refPrice: 0.05 });
const msg = (seq: number, at: string, record: DecisionRecord | OutcomeRecord, payer = "0.0.9"): TopicMessage => ({ seq, consensusAt: at, payer, record: JSON.parse(canonical(record)), raw: canonical(record), txId: null });

test("verify passes a decision-then-trade log, and flags a trade that reached consensus before its decision", async () => {
  const d = decision(1);
  const msgs = [msg(1, "1000.000000001", d), msg(2, "1010.0", outcome(d, 2, ["0.0.7@999.0", "0.0.7@1001.0"]))];
  const times: Record<string, string> = { "0.0.7@999.0": "1001.5", "0.0.7@1001.0": "1003.0" };
  const ok = await verifyMessages("0.0.1", msgs, async (id) => times[id] ?? null);
  assert.deepEqual(ok.agents[0].checks.map((c) => c.ok), [true, true, true]);
  const early = await verifyMessages("0.0.1", msgs, async (id) => (id === "0.0.7@999.0" ? "999.9" : times[id]));
  assert.equal(early.agents[0].checks.find((c) => c.id === "decision_first")!.ok, false);
});

test("verify flags an outcome whose decision isn't on the topic, and a second writer", async () => {
  const d = decision(1), ghost = decision(7);
  const msgs = [msg(1, "1000.0", d), msg(2, "1010.0", outcome(ghost, 2, [])), msg(3, "1020.0", outcome(d, 3, []), "0.0.666")];
  const r = await verifyMessages("0.0.1", msgs, async () => null);
  const checks = Object.fromEntries(r.agents[0].checks.map((c) => [c.id, c.ok]));
  assert.equal(checks.linked, false);
  assert.equal(checks.single_writer, false);
});
