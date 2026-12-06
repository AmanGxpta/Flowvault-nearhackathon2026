// Server side of the paid data endpoint (x402, Hedera testnet): one price confirmation from three independent sources for 0.01 HBAR.
// Without a payment it answers 402 with the payment requirements; with one, the facilitator verifies and settles it
// and the data is returned with the settled transaction id. FlowVault's agents buy it before deciding.
import { requirements, settle } from "./x402.ts";
import { serverSetting } from "../server-setting.ts";

async function sources(asset: "HBAR" | "ETH") {
  const get = async (source: string, url: string, pick: (j: any) => number) => {
    try { const r = await fetch(url, { headers: { accept: "application/json" } }); const p = pick(await r.json()); return p > 0 ? { source, price: p } : null; } catch { return null; }
  };
  const list = await Promise.all([
    get("coinbase", `https://api.coinbase.com/api/v3/brokerage/market/products/${asset}-USD/ticker?limit=1`, (j) => Number(j.trades?.[0]?.price ?? j.best_bid ?? 0)),
    get("kraken", `https://api.kraken.com/0/public/Ticker?pair=${asset}USD`, (j) => Number((Object.values(j.result ?? {})[0] as any)?.c?.[0] ?? 0)),
    asset === "HBAR" ? get("saucerswap", "https://api.saucerswap.finance/tokens/0.0.1456986", (j) => Number(j.priceUsd ?? 0)) : Promise.resolve(null),
  ]);
  return list.filter(Boolean) as { source: string; price: number }[];
}

export async function confirmHandler(r: Request): Promise<Response> {
  const asset = new URL(r.url).searchParams.get("asset") === "ETH" ? "ETH" : "HBAR";
  const payTo = (await serverSetting("HEDERA_OPERATOR_ID")) ?? "";
  const req = requirements(payTo);
  const resource = { url: r.url, description: `${asset}/USD price confirmation from Coinbase, Kraken and SaucerSwap`, mimeType: "application/json" };
  const header = r.headers.get("x-payment") ?? r.headers.get("payment-signature");
  if (!header) return Response.json({ x402Version: 2, error: "Payment required", resource, accepts: [req] }, { status: 402 });
  try {
    const paid = await settle(header, req);
    const s = await sources(asset);
    const prices = s.map((x) => x.price).sort((a, b) => a - b);
    const median = prices.length ? prices[Math.floor(prices.length / 2)] : null;
    return Response.json({ asset, median, sources: s, at: new Date().toISOString(), payment: paid }, { headers: { "X-PAYMENT-RESPONSE": btoa(JSON.stringify({ success: true, ...paid, network: req.network })) } });
  } catch (e) {
    return Response.json({ x402Version: 2, error: (e as Error).message, resource, accepts: [req] }, { status: 402 });
  }
}
