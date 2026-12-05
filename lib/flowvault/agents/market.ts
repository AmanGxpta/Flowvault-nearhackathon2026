// Live market data for agent decisions. Real mainnet HBAR/USD prices (agents trade on testnet pools, whose prices
// are arbitrary, so the SIGNAL comes from the real market and the FILL from the testnet pool):
//   primary     Coinbase Exchange public candles, HBAR-USD, 30 minutes (no key)
//   cross-check SaucerSwap mainnet API, WHBAR priceUsd (no key)
// If the primary can't be read, the agent holds; if the two disagree by more than 3%, the agent holds (core.ts).
import type { Candle, MarketView } from "./core.ts";

const coinbase = (asset: Asset) => `https://api.coinbase.com/api/v3/brokerage/market/products/${asset}-USD/candles`;
const SAUCER = "https://api.saucerswap.finance/tokens/0.0.1456986";
export type Asset = "HBAR" | "ETH";
export const PRIMARY_SOURCE = "coinbase:HBAR-USD:30m";
export const sourceFor = (asset: Asset) => `coinbase:${asset}-USD:30m`;

export async function candles(limit = 96, now = Date.now(), asset: Asset = "HBAR"): Promise<Candle[]> {
  const end = Math.floor(now / 1000);
  const start = end - limit * 1800;
  const r = await fetch(`${coinbase(asset)}?granularity=THIRTY_MINUTE&start=${start}&end=${end}&limit=${limit}`, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`Coinbase ${asset} candles ${r.status}`);
  const j = (await r.json()) as { candles?: { start: string; close: string }[] };
  return (j.candles ?? [])
    .map((c) => ({ t: Number(c.start) * 1000 + 1800_000, close: Number(c.close) })) // a candle is known at its close
    .filter((c) => c.t <= now && c.close > 0)
    .sort((a, b) => a.t - b.t);
}

export async function crossCheck(asset: Asset = "HBAR"): Promise<MarketView["crossCheck"]> {
  if (asset === "ETH") {
    const { ethUsd } = await import("./uniswap.ts");
    const p = await ethUsd();
    return p ? { price: p, source: "uniswap:mainnet:ETH-USDC", at: Date.now() } : null;
  }
  try {
    const r = await fetch(SAUCER, { headers: { accept: "application/json" } });
    if (!r.ok) return null;
    const j = (await r.json()) as { priceUsd?: number };
    return j.priceUsd && j.priceUsd > 0 ? { price: j.priceUsd, source: "saucerswap:mainnet:WHBAR", at: Date.now() } : null;
  } catch {
    return null;
  }
}

/** Kraken public OHLC, 30-minute candles: the fallback when Coinbase doesn't answer (no key). */
export async function krakenCandles(now = Date.now(), asset: Asset = "HBAR"): Promise<Candle[]> {
  const r = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${asset}USD&interval=30`, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`Kraken ${asset} candles ${r.status}`);
  const j = (await r.json()) as { error?: string[]; result?: Record<string, unknown> };
  const rows = Object.entries(j.result ?? {}).find(([k]) => k !== "last")?.[1] as [number, string, string, string, string][] | undefined;
  return (rows ?? [])
    .map((c) => ({ t: c[0] * 1000 + 1800_000, close: Number(c[4]) }))
    .filter((c) => c.t <= now && c.close > 0)
    .slice(-96);
}

/** Never throws: an unreadable market is an empty view, and every strategy holds on it. Coinbase first (two tries),
 * then Kraken; the source used is recorded in the decision. */
export async function marketView(now = Date.now(), asset: Asset = "HBAR"): Promise<MarketView> {
  const x = crossCheck(asset);
  let c: Candle[] = [];
  let source = sourceFor(asset);
  for (let i = 0; i < 2 && c.length < 40; i++) c = await candles(96, now, asset).catch(() => [] as Candle[]);
  if (c.length < 40) {
    const k = await krakenCandles(now, asset).catch(() => [] as Candle[]);
    if (k.length > c.length) { c = k; source = `kraken:${asset}USD:30m`; }
  }
  return { candles: c, crossCheck: await x, source, observedAt: now };
}
