// ERC-8004 registration file for one agent (public): what its on-chain agentURI points to. Served live, so the
// card shows the agent's current ENS name, state and registration without another transaction.
import { json, failure } from "@/lib/flowvault/store";
import { agentGet, fleetGet } from "@/lib/flowvault/agents/store";
import { describeAgent } from "@/lib/flowvault/agents/runner";
import { registrationFile } from "@/lib/flowvault/agents/identity";

export async function GET(r: Request) {
  try {
    const id = new URL(r.url).searchParams.get("id") ?? "";
    const a = /^[0-9a-f-]{36}$/.test(id) ? await agentGet(id) : null;
    if (!a) return json({ error: "No such agent." }, undefined, 404);
    const fleet = await fleetGet(a.owner);
    const base = new URL(r.url).origin;
    const card = registrationFile({ label: a.label, description: describeAgent(a, a.owner), ens: a.ensName ?? null, hederaAccount: a.account ?? "", hcsTopic: fleet?.topicId ?? "", web: `${base}/?view=agents`, agentId: a.identity?.agentId ?? null });
    return json({ ...card, active: a.state !== "pruned", flowvault: { state: a.state, generation: a.generation, parent: a.parentId, verify: fleet ? `${base}/?view=verify&topic=${fleet.topicId}` : null } });
  } catch (e) {
    return failure(e);
  }
}
