// Starts a demo fleet on a deployment, owned by a TEST MetaMask-style key (not anyone's real wallet): sign-in, test
// USDC from the faucet, a Smart DCA and a Momentum agent on Hedera with real ERC-20 allowances, so the deployment's
// cron builds a public track record. Testnet only.
//   node --experimental-strip-types scripts/agents-demo-fleet.ts https://flowvault-agentic.amangpt314.workers.dev
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createWalletClient, createPublicClient, http, encodeFunctionData, parseAbi, defineChain } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
const BASE = process.argv[2];
const STATE = process.argv[3] ?? "work/agents-demo-owner.json";
if (!BASE) throw new Error("Give the deployment URL.");
const log = (k: string, v: unknown) => console.log(k.padEnd(24), typeof v === "string" ? v : JSON.stringify(v));
const hedera = defineChain({ id: 296, name: "Hedera Testnet", nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 }, rpcUrls: { default: { http: ["https://testnet.hashio.io/api"] } } });
const pk = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")).pk : generatePrivateKey();
writeFileSync(STATE, JSON.stringify({ pk }));
const me = privateKeyToAccount(pk);
const wallet = createWalletClient({ account: me, chain: hedera, transport: http() }), pub = createPublicClient({ chain: hedera, transport: http() });
let cookie = "";
async function api(path: string, body?: unknown) {
  const r = await fetch(BASE + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", origin: BASE, cookie }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0];
  const j: any = await r.json();
  if (!r.ok) throw new Error(`${path}: ${j.error}`);
  return j;
}
const c = await api("/api/agents/auth", { op: "challenge_evm", address: me.address });
log("signed in", await api("/api/agents/auth", { op: "prove_evm", challengeId: c.challengeId, signature: await me.signMessage({ message: c.message }) }));
let f = await api("/api/agents");
if (!f.balances.usdc || BigInt(f.balances.usdc) < 30_000_000n) log("faucet", (await api("/api/agents", { op: "faucet" })).url);
for (const kind of ["smart_dca", "momentum"] as const)
  if (!f.agents?.some((a: any) => a.kind === kind && a.state !== "pruned")) log(`created ${kind}`, (await api("/api/agents", { op: "create", kind, baseIn: "500000" })).agent.label);
f = await api("/api/agents");
for (const a of f.agents.filter((x: any) => x.state === "active" && BigInt(x.allowance ?? "0") < 5_000_000n)) {
  const h = await wallet.sendTransaction({ to: "0x0000000000000000000000000000000000001549", data: encodeFunctionData({ abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", args: [a.evm, 25_000_000n] }), gas: 1_000_000n });
  log(`allowance → ${a.label}`, (await pub.waitForTransactionReceipt({ hash: h })).status + " 25 USDC");
}
await new Promise((r) => setTimeout(r, 5000));
for (const a of (await api("/api/agents")).agents.filter((x: any) => x.state === "active")) {
  const r = (await api("/api/agents", { op: "run", id: a.id })).result;
  log(`run ${a.label}`, `${r.action}/${r.verdict}: ${r.why}${r.outcome ? " → " + r.outcome.record.status : ""}`);
}
f = await api("/api/agents");
log("topic", f.fleet.topicUrl);
log("verify", `${BASE}/?view=verify&topic=${f.fleet.topicId}`);
for (const a of f.agents) log(a.label, { account: a.account, erc8004: a.identity?.agentId ?? null, allowance: a.allowance });
process.exit(0);
