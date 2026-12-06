import test from "node:test";
import assert from "node:assert/strict";
import { PrivateKey, Transaction, TransferTransaction } from "@hiero-ledger/sdk";
import { FEE_PAYER, PRICE_TINYBAR, payment, requirements } from "../lib/flowvault/agents/x402.ts";

test("x402 payment: an HBAR transfer from the agent to payTo, fee paid by the facilitator, signed by the agent", async () => {
  const key = PrivateKey.generateECDSA();
  const req = requirements("0.0.11691101");
  const header = await payment("0.0.555", key, req, { url: "https://example.test/confirm", description: "test" });
  const p = JSON.parse(atob(header));
  assert.equal(p.x402Version, 2);
  assert.deepEqual(p.accepted, req);
  const tx = Transaction.fromBytes(Uint8Array.from(atob(p.payload.transaction), (c) => c.charCodeAt(0))) as TransferTransaction;
  // The facilitator's fee payer owns the transaction id (it pays the fee), and is never a sender of value.
  assert.equal(tx.transactionId!.accountId!.toString(), FEE_PAYER);
  const moves: Record<string, string> = Object.fromEntries([...tx.hbarTransfers].map(([acct, h]) => [acct.toString(), h.toTinybars().toString()]));
  assert.deepEqual(moves, { "0.0.555": `-${PRICE_TINYBAR}`, "0.0.11691101": PRICE_TINYBAR });
  assert.equal((moves as Record<string, string>)[FEE_PAYER], undefined); // deepEqual narrowed the type
  // Signed by the agent's key only (the facilitator adds its own signature at settlement).
  assert.ok(key.publicKey.verifyTransaction(tx), "agent's signature verifies");
  assert.equal(PrivateKey.generateECDSA().publicKey.verifyTransaction(tx), false);
});

test("x402 requirements: exact scheme on Hedera testnet, HBAR, 0.01 HBAR, facilitator fee payer", () => {
  const r = requirements("0.0.7");
  assert.equal(r.scheme, "exact");
  assert.equal(r.network, "hedera:testnet");
  assert.equal(r.asset, "0.0.0");
  assert.equal(r.amount, "1000000");
  assert.equal(r.extra.feePayer, FEE_PAYER);
});
