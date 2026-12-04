// Public verification of any agent fleet's HCS topic (no sign-in). The same checks run in the browser on the
// Verify page; this endpoint exists so a judge can curl it: GET /api/agents/verify?topic=0.0.x
import { json, failure } from "@/lib/flowvault/store";
import { verifyTopic } from "@/lib/flowvault/agents/verify";

export async function GET(r: Request) {
  try {
    const topic = new URL(r.url).searchParams.get("topic") ?? "";
    return json(await verifyTopic(topic));
  } catch (e) {
    return failure(e);
  }
}
