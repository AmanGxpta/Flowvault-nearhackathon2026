// MCP server for FlowVault agents (Streamable HTTP, JSON responses). Public and read-only: any MCP client (Claude,
// ChatGPT, another agent) can find a fleet, read an agent's decisions and recompute its Arena score from Hedera's own
// data. Each agent's ENS name publishes this URL as `agent-endpoint[mcp]` (ENSIP-26).
import { verifyTopic } from "@/lib/flowvault/agents/verify";
import { agentGet, fleetGet } from "@/lib/flowvault/agents/store";
import { describeAgent } from "@/lib/flowvault/agents/runner";

const PROTOCOL = "2025-06-18";
const TOOLS = [
  {
    name: "verify_fleet",
    description: "Re-check an agent fleet from its Hedera Consensus Service topic: every agent's decisions, outcomes, Arena score vs plain DCA, and whether each trade reached consensus after its decision.",
    inputSchema: { type: "object", properties: { topic: { type: "string", description: "HCS topic id, e.g. 0.0.11746389" } }, required: ["topic"] },
  },
  {
    name: "get_agent",
    description: "One FlowVault agent: strategy, limits, Hedera account, ERC-8004 identity, ENS name, state and its fleet's HCS topic.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "FlowVault agent id (uuid), as in its ERC-8004 card URL" } }, required: ["id"] },
  },
  {
    name: "get_decisions",
    description: "An agent's most recent trades from the public HCS record: the decision's reasoning, status, amounts and transaction links.",
    inputSchema: { type: "object", properties: { topic: { type: "string" }, agent: { type: "string", description: "agent id or label" }, limit: { type: "number" } }, required: ["topic", "agent"] },
  },
];

const ok = (id: unknown, result: unknown) => Response.json({ jsonrpc: "2.0", id, result }, { headers: { "cache-control": "no-store", "access-control-allow-origin": "*" } });
const err = (id: unknown, code: number, message: string) => Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { headers: { "access-control-allow-origin": "*" } });
const text = (id: unknown, data: unknown) => ok(id, { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data });

async function call(name: string, args: Record<string, unknown>) {
  if (name === "verify_fleet") {
    const v = await verifyTopic(String(args.topic ?? ""));
    return { topic: v.topic, messages: v.messages, agents: v.agents.map((a) => ({ agent: a.agent, label: a.label, account: a.account, state: a.state, score: a.score, checks: a.checks })) };
  }
  if (name === "get_agent") {
    const a = await agentGet(String(args.id ?? ""));
    if (!a) throw new Error("No such agent.");
    const fleet = await fleetGet(a.owner);
    return { id: a.id, label: a.label, ens: a.ensName ?? null, state: a.state, kind: a.kind, venue: a.venue ?? "hedera", generation: a.generation, params: a.params, limits: a.limits, hederaAccount: a.account, evm: a.evm ?? null, erc8004: a.identity ?? null, hcsTopic: fleet?.topicId ?? null, description: describeAgent(a, a.owner) };
  }
  if (name === "get_decisions") {
    const v = await verifyTopic(String(args.topic ?? ""));
    const key = String(args.agent ?? "");
    const a = v.agents.find((x) => x.agent === key || x.label === key);
    if (!a) throw new Error("No such agent on that topic.");
    return { agent: a.agent, label: a.label, score: a.score, trades: a.trades.slice(0, Math.min(25, Number(args.limit ?? 10))) };
  }
  throw new Error(`Unknown tool ${name}`);
}

export async function POST(r: Request) {
  let body: any;
  try { body = await r.json(); } catch { return err(null, -32700, "Parse error"); }
  const { id, method, params } = body ?? {};
  if (method?.startsWith("notifications/")) return new Response(null, { status: 202 });
  try {
    if (method === "initialize")
      return ok(id, { protocolVersion: params?.protocolVersion ?? PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "flowvault-agents", version: "1.0.0" }, instructions: "Read-only access to FlowVault agent fleets on Hedera: decisions are on HCS before trades; scores are recomputed from those records." });
    if (method === "ping") return ok(id, {});
    if (method === "tools/list") return ok(id, { tools: TOOLS });
    if (method === "tools/call") return text(id, await call(params?.name, params?.arguments ?? {}));
    return err(id, -32601, `Method not found: ${method}`);
  } catch (e) {
    return ok(id, { content: [{ type: "text", text: (e as Error).message }], isError: true });
  }
}

export async function GET() {
  return Response.json({ name: "flowvault-agents", transport: "streamable-http (POST JSON-RPC)", tools: TOOLS.map((t) => t.name) }, { headers: { "access-control-allow-origin": "*" } });
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, GET, OPTIONS", "access-control-allow-headers": "content-type, mcp-protocol-version, mcp-session-id" } });
}
