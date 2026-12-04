// End-to-end as a MetaMask owner (an EVM key on Hedera testnet), through the running app: personal_sign sign-in
// (creates the Hedera account on first sign-in), test USDC from the faucet, an agent, an ERC-20 approve() as the
// allowance, one live cycle, then a transfer-approved large move. Testnet only.
//   node --experimental-strip-types scripts/agents-e2e-evm.ts [baseUrl] [stateFile]
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createWalletClient, createPublicClient, http, encodeFunctionData, parseAbi, defineChain } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
const BASE = process.argv[2] ?? "http://localhost:5173";
const STATE = process.argv[3] ?? "work/agents-e2e-evm-owner.json";
const log = (k: string, v: unknown) => console.log(k.padEnd(26), typeof v === "string" ? v : JSON.stringify(v));
const hedera = defineChain({ id: 296, name: "Hedera Testnet", nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 }, rpcUrls: { default: { http: ["https://testnet.hashio.io/api"] } } });
const pk = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")).pk : generatePrivateKey();
writeFileSync(STATE, JSON.stringify({ pk }));
const me = privateKeyToAccount(pk);
const wallet = createWalletClient({ account: me, chain: hedera, transport: http() });
const pub = createPublicClient({ chain: hedera, transport: http() });
let cookie = "";
async function api(path: string, body?: unknown) {
  const r = await fetch(BASE + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", origin: BASE, cookie }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0];
  const j: any = await r.json();
  if (!r.ok) throw new Error(`${path}: ${j.error}`);
  return j;
}
const USDC = "0x0000000000000000000000000000000000001549"; // 0.0.5449
const erc20 = parseAbi(["function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)"]);

log("owner evm", me.address);
const c = await api("/api/agents/auth", { op: "challenge_evm", address: me.address });
const signed = await api("/api/agents/auth", { op: "prove_evm", challengeId: c.challengeId, signature: await me.signMessage({ message: c.message }) });
log("signed in", signed);
let f = await api("/api/agents");
if (!f.balances.usdc || BigInt(f.balances.usdc) < 5_000_000n) log("faucet", (await api("/api/agents", { op: "faucet" })).url);
if (!f.agents?.some((a: any) => a.state === "active")) log("created", (await api("/api/agents", { op: "create", kind: "smart_dca", limits: { approvalAbove: "1000000" } })).agent.label);
f = await api("/api/agents");
const a = f.agents.find((x: any) => x.state === "active");
log("agent", `${a.label} ${a.account} evm ${a.evm}`);
const h = await wallet.sendTransaction({ to: USDC, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [a.evm, 10_000_000n] }), gas: 1_000_000n });
const rc = await pub.waitForTransactionReceipt({ hash: h });
log("ERC-20 approve (MetaMask)", `${rc.status} ${h}`);
await new Promise((r) => setTimeout(r, 6000));
f = await api("/api/agents");
log("allowance (native view)", f.agents.find((x: any) => x.id === a.id).allowance);
const run = (await api("/api/agents", { op: "run", id: a.id })).result;
log("run", `${run.action} / ${run.verdict} — ${run.why}`);
if (run.outcome) log("outcome", `${run.outcome.record.status} ${run.outcome.record.note ?? ""}`);
f = await api("/api/agents");
const pend = f.approvals.find((x: any) => x.status === "pending" && x.mode === "transfer");
if (pend) {
  const t = await wallet.sendTransaction({ to: USDC, data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [pend.agentEvm, BigInt(pend.amount)] }), gas: 1_000_000n });
  log("owner approves by transfer", `${(await pub.waitForTransactionReceipt({ hash: t })).status} ${t}`);
  await new Promise((r) => setTimeout(r, 6000));
  log("settle", (await api("/api/agents", { op: "settle" })).settled);
}
f = await api("/api/agents");
for (const e of f.events.slice(0, 6)) log(`event ${e.kind}`, `${e.record?.status ?? e.record?.event ?? e.record?.proposal?.action ?? ""} ${e.note ?? ""}`);
process.exit(0);
