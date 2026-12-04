// End-to-end through the running app (npm run dev): a simulated owner signs in with its Hedera key, creates agents,
// grants each an allowance, runs a cycle, and reads the fleet and its verification back. Testnet only.
//   node --experimental-strip-types scripts/agents-e2e.ts [baseUrl] [ownerStateFile]
import { readFileSync, writeFileSync, existsSync } from "node:fs";
for (const l of readFileSync(".dev.vars", "utf8").split("\n")) {
  const m = l.match(/^([A-Z_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
}
const H = await import("../lib/flowvault/agents/hedera.ts");
const { prefixed } = await import("../lib/flowvault/agents/owner-auth.ts");
const { AccountAllowanceApproveTransaction, PrivateKey } = await import("@hiero-ledger/sdk");
const BASE = process.argv[2] ?? "http://localhost:5173";
const STATE = process.argv[3] ?? "work/agents-e2e-owner.json";
const log = (k: string, v: unknown) => console.log(k.padEnd(26), typeof v === "string" ? v : JSON.stringify(v));
let cookie = "";
async function api(path: string, body?: unknown) {
  const r = await fetch(BASE + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", origin: BASE, cookie }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0];
  const j: any = await r.json();
  if (!r.ok) throw new Error(`${path}: ${j.error}`);
  return j;
}

let owner: { account: string; key: string };
if (existsSync(STATE)) owner = JSON.parse(readFileSync(STATE, "utf8"));
else {
  const o = await H.createAgentAccount("FlowVault e2e owner", 80);
  await H.associate(o.account, o.key, [H.TESTNET_USDC]);
  const q = await H.quoteV1(50n * 10n ** 8n, [H.WHBAR, H.TESTNET_USDC]);
  const s = await H.swapExactHbarForTokens(o.account, o.key, H.TESTNET_USDC, 50n * 10n ** 8n, (q[1] * 95n) / 100n, o.account);
  log("owner funded", s.status);
  owner = { account: o.account, key: o.key.toStringRaw() };
  writeFileSync(STATE, JSON.stringify(owner));
}
const key = PrivateKey.fromStringECDSA(owner.key);
log("owner", H.accountUrl(owner.account));

const c = await api("/api/agents/auth", { op: "challenge", account: owner.account });
const sig = Buffer.from(key.sign(new TextEncoder().encode(prefixed(c.message)))).toString("hex");
log("signed in as", (await api("/api/agents/auth", { op: "prove", challengeId: c.challengeId, signature: sig })).owner);

let fleet = await api("/api/agents");
for (const kind of ["smart_dca", "momentum"] as const) {
  if (fleet.agents?.some((a: any) => a.kind === kind && a.state !== "pruned")) continue;
  const a = (await api("/api/agents", { op: "create", kind })).agent;
  log(`created ${kind}`, `${a.label} ${H.accountUrl(a.account)}`);
}
fleet = await api("/api/agents");
log("topic", fleet.fleet.topicUrl);
const oc = H.agentClient(owner.account, key);
for (const a of fleet.agents.filter((x: any) => x.state === "active")) {
  if (BigInt(a.allowance ?? "0") < 2_000_000n) {
    const r = await new AccountAllowanceApproveTransaction().approveTokenAllowance(H.TESTNET_USDC, owner.account, a.account, 10_000_000 as any).execute(oc);
    log(`allowance → ${a.label}`, (await r.getReceipt(oc)).status.toString() + " 10 USDC");
  }
}
await new Promise((r) => setTimeout(r, 5000));
for (const a of (await api("/api/agents")).agents.filter((x: any) => x.state === "active")) {
  const r = (await api("/api/agents", { op: "run", id: a.id })).result;
  log(`run ${a.label}`, `${r.action} / ${r.verdict} — ${r.why}`);
  if (r.outcome) log("  outcome", `${r.outcome.record.status} in ${r.outcome.record.amountIn} out ${r.outcome.record.amountOut}`);
}
fleet = await api("/api/agents");
for (const a of fleet.agents) log(`score ${a.label}`, { state: a.state, allowance: a.allowance, ...a.score });
const v = await api(`/api/agents/verify?topic=${fleet.fleet.topicId}`);
for (const a of v.agents) log(`verify ${a.label}`, a.checks.map((x: any) => `${x.id}:${x.ok}`).join(" "));
process.exit(0);
