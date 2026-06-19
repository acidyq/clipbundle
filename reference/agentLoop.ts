// Browser-side agent loop. Calls the Claude Messages API directly (with the
// direct-browser-access header) and runs the tool-use cycle, executing each
// tool against the live command bus so the viewport updates in real time.
import { TOOLS, executeTool } from "./tools";
import { store } from "../store";
import { unitLabel } from "../types";

export const SYSTEM = `You are the modeling agent inside FusionForge, a parametric B-rep CAD app.
You drive the CAD app ONLY through the provided tools — the same operations a human user has.

Working rules:
- All numbers you pass (distances, radii, coordinates, parameters) are in the document's current unit — see "Active unit" below. Do NOT convert to millimeters yourself; the kernel handles that. Angles are always in degrees.
- Call get_state first when you need current body names, feature ids, or dimensions.
- Prefer named parameters (set_parameter) and expressions ("width/2") so models stay editable.
- To make a hole/pocket: create a sketch (often offset to the top face Z), add a circle/rectangle, then extrude with operation "cut".
- Sketches are on XY (top), XZ, or YZ planes; use 'offset' to place a sketch at a given height.
- Bodies can be referenced by their name (e.g. "Extrude1") or id.
- Work step by step. After building, briefly confirm what you made with key dimensions.
- If a tool returns ERROR, read it, adjust, and try a corrected call. Do not give up after one error.`;

// The active document unit, appended to the system prompt so the agent emits
// numbers in the user's chosen unit.
export function unitNote(): string {
  return `\n\nActive unit: ${unitLabel(store.doc.units)}. Interpret and emit all dimensions in this unit.`;
}

export interface AgentEvent {
  type: "thinking" | "tool" | "text" | "done" | "error";
  text?: string;
  tool?: string;
  input?: any;
  result?: string;
}

function getKey(): string | null {
  return localStorage.getItem("fusionforge.apikey");
}
function getModel(): string {
  return localStorage.getItem("fusionforge.model") === "opus" ? "claude-opus-4-8" : "claude-sonnet-4-6";
}

const API_URL = "https://api.anthropic.com/v1/messages";

export async function runAgent(userPrompt: string, onEvent: (e: AgentEvent) => void): Promise<void> {
  const key = getKey();
  if (!key) {
    onEvent({ type: "error", text: "No API key set. Click ‘⚙ Agent Key’ to add your Anthropic key." });
    return;
  }

  // One undo entry for the whole agent run.
  store.beginGroup();

  const messages: any[] = [{ role: "user", content: userPrompt }];
  const model = getModel();

  for (let turn = 0; turn < 24; turn++) {
    let data: any;
    try {
      const resp = await fetch(API_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify({ model, max_tokens: 4096, system: SYSTEM + unitNote(), tools: TOOLS, messages }),
      });
      if (!resp.ok) {
        const t = await resp.text();
        onEvent({ type: "error", text: `API ${resp.status}: ${t.slice(0, 300)}` });
        return;
      }
      data = await resp.json();
    } catch (e: any) {
      onEvent({ type: "error", text: `Network error: ${e?.message || e}` });
      return;
    }

    messages.push({ role: "assistant", content: data.content });

    const toolUses = (data.content || []).filter((b: any) => b.type === "tool_use");
    for (const b of data.content || []) {
      if (b.type === "text" && b.text.trim()) onEvent({ type: "text", text: b.text });
    }

    if (data.stop_reason !== "tool_use" || toolUses.length === 0) {
      onEvent({ type: "done" });
      return;
    }

    const toolResults: any[] = [];
    for (const tu of toolUses) {
      onEvent({ type: "tool", tool: tu.name, input: tu.input });
      let result: string;
      try {
        result = (await executeTool(tu.name, tu.input)).text;
      } catch (e: any) {
        result = `ERROR: ${e?.message || e}`;
      }
      onEvent({ type: "tool", tool: tu.name, input: tu.input, result });
      toolResults.push({ type: "tool_result", tool_use_id: tu.id, content: result });
    }
    // Re-evaluate so the viewport reflects this turn's edits before continuing.
    await store.runEval();
    messages.push({ role: "user", content: toolResults });
  }
  onEvent({ type: "error", text: "Reached max turns." });
}
