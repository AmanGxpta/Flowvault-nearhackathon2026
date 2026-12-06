// x402 on Hedera ("exact" scheme, hedera:testnet). Agents pay for their own data: FlowVault sells a paid price
// confirmation (Coinbase + Kraken + SaucerSwap at one moment) for 0.01 HBAR, and each Hedera agent buys it from its
// OWN account before deciding. The client builds a TransferTransaction (agent → payTo) whose transaction id belongs
// to the facilitator's fee payer, signs it, and sends it base64-encoded; the resource server has the facilitator
// verify and settle it (the facilitator pays the network fee). The settled transaction id goes into the decision.
import "./protobuf-fix.ts";
import { AccountId, Hbar, PrivateKey, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";

export const FACILITATOR = "https://x402.org/facilitator";
export const FEE_PAYER = "0.0.9185802";
export const NETWORK = "hedera:testnet";
export const PRICE_TINYBAR = "1000000"; // 0.01 HBAR

export interface Requirements {
  scheme: "exact";
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { feePayer: string };
}
export const requirements = (payTo: string): Requirements => ({ scheme: "exact", network: NETWORK, amount: PRICE_TINYBAR, asset: "0.0.0", payTo, maxTimeoutSeconds: 180, extra: { feePayer: FEE_PAYER } });

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));

/** Client side: the partially signed HBAR transfer, as the x402 PaymentPayload (base64 JSON for the header). */
export async function payment(account: string, key: PrivateKey, req: Requirements, resource: { url: string; description: string }) {
  const tx = new TransferTransaction()
    .addHbarTransfer(account, Hbar.fromTinybars(`-${req.amount}`))
    .addHbarTransfer(req.payTo, Hbar.fromTinybars(req.amount))
    .setTransactionId(TransactionId.generate(AccountId.fromString(req.extra.feePayer)))
    // Testnet consensus nodes the facilitator may submit to; freezing without a Client opens no network channels.
    .setNodeAccountIds(["0.0.3", "0.0.4", "0.0.5", "0.0.6", "0.0.7"].map((n) => AccountId.fromString(n)))
    .freeze();
  const signed = await tx.sign(key);
  const payload = { x402Version: 2, resource: { ...resource, mimeType: "application/json" }, accepted: req, payload: { transaction: b64(signed.toBytes()) } };
  return btoa(JSON.stringify(payload));
}

/** Server side: facilitator /verify then /settle. Returns the settled transaction id, or throws with the reason. */
export async function settle(paymentHeader: string, req: Requirements) {
  const paymentPayload = JSON.parse(atob(paymentHeader));
  const body = JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: req });
  const post = async (path: string) => {
    const r = await fetch(FACILITATOR + path, { method: "POST", headers: { "content-type": "application/json" }, body });
    const j: any = await r.json().catch(() => ({}));
    return { ok: r.ok, j };
  };
  const v = await post("/verify");
  if (!v.ok || v.j.isValid === false) throw new Error(`x402 verify: ${v.j.invalidReason ?? v.j.error ?? v.j.message ?? "rejected"}`);
  const s = await post("/settle");
  if (!s.ok || s.j.success === false) throw new Error(`x402 settle: ${s.j.errorReason ?? s.j.error ?? s.j.message ?? "failed"}`);
  return { transactionId: (s.j.transactionId ?? s.j.transaction ?? s.j.txHash) as string, payer: s.j.payer as string, raw: s.j };
}

/** The agent buys one paid confirmation. Never throws: on any failure it returns null and the agent goes on without. */
export async function buyConfirmation(baseUrl: string, account: string, key: PrivateKey, asset: "HBAR" | "ETH", fetcher: (url: string, init?: RequestInit) => Promise<Response> = fetch) {
  const url = `${baseUrl}/api/agents/x402/confirm?asset=${asset}`;
  try {
    const first = await fetcher(url);
    if (first.status !== 402) return null;
    const pr: any = await first.json();
    const req: Requirements | undefined = pr.accepts?.find((a: Requirements) => a.network === NETWORK && a.scheme === "exact");
    if (!req || req.amount !== PRICE_TINYBAR) return null; // never pay a price the agent didn't expect
    const header = await payment(account, key, req, { url, description: pr.resource?.description ?? "price confirmation" });
    const paid = await fetcher(url, { headers: { "X-PAYMENT": header, "PAYMENT-SIGNATURE": header } });
    if (!paid.ok) return null;
    const data: any = await paid.json();
    return { price: data.median as number, sources: data.sources as { source: string; price: number }[], txId: data.payment?.transactionId as string, amount: req.amount };
  } catch {
    return null;
  }
}
