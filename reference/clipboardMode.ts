// ---------------------------------------------------------------------------
// "Better Clipboard" agent backend. Same command bus and same tool catalog as
// the API agent (agentLoop.ts), but the LLM round-trip is performed by a human
// pasting through a free web chatbot (Claude.ai / ChatGPT / Gemini) instead of
// a metered fetch() to the Anthropic API.
//
//   Copy prompt  -> paste into chatbot
//   chatbot reply (one ```ffcall block of JSON Lines) -> paste back -> Apply
//   FusionForge runs each call via executeTool (the SAME function the API loop
//   uses), re-evaluates, then auto-builds the next "continue" block to paste.
//
// This file is the ONLY new module; it reuses TOOLS + executeTool from tools.ts
// and SYSTEM from agentLoop.ts so there is a single source of truth.
// ---------------------------------------------------------------------------
import { TOOLS, executeTool } from "./tools";
import { SYSTEM, unitNote, type AgentEvent } from "./agentLoop";
import { store } from "../store";

export const FFCALL_VERSION = "ffcall/1";

// One tool call as the chatbot emits it (shape mirrors the API `tool_use` block).
export interface ParsedCall {
  call: string;
  input: any;
}

export interface ParsedBatch {
  status: "continue" | "done";
  note?: string;
  calls: ParsedCall[];
  warnings: string[]; // non-fatal: malformed lines we skipped
}

export type ParseResult =
  | { ok: true; batch: ParsedBatch }
  | { ok: false; error: string };

export interface ApplyReport {
  lines: string[]; // per-call result lines, for the log
  hadError: boolean;
  status: "continue" | "done";
  nextPrompt?: string; // continuation block to paste back (offline tool_result)
}

// --- Prompt building --------------------------------------------------------

// Render the live TOOLS array as a compact protocol spec. Adding a tool to
// TOOLS automatically surfaces it here — no second catalog to maintain.
export function renderToolCatalog(): string {
  return TOOLS.map((t) => {
    const props = t.input_schema?.properties ?? {};
    const required: string[] = t.input_schema?.required ?? [];
    const args = Object.keys(props)
      .map((k) => (required.includes(k) ? k : `${k}?`))
      .join(", ");
    return `- ${t.name}(${args})\n    ${t.description}`;
  }).join("\n");
}

function stateBlock(): string {
  return JSON.stringify(store.lastResult?.summary ?? { note: "empty document" });
}

const PROTOCOL_SPEC = [
  `## Response protocol (MANDATORY)`,
  `Reply with EXACTLY ONE fenced code block tagged \`ffcall\`. Inside it, use JSON Lines (one JSON object per line). No prose inside the block.`,
  `1. First line is the header: {"protocol":"${FFCALL_VERSION}","status":"continue","note":"<short summary>"}`,
  `2. Then one line per tool call: {"call":"<tool_name>","input":{ ... }}`,
  `3. Set "status":"done" in the header when the user's request is fully satisfied; otherwise "continue".`,
  ``,
  `Rules:`,
  `- Use "$N" (1-based) as a value to reference the id created by the Nth call line in THIS block (create_sketch/extrude/revolve/boolean mint ids you cannot see). Example: extrude the sketch made by call #2 with {"sketch_id":"$2"}.`,
  `- Bodies may also be referenced by name (e.g. "Extrude1").`,
  `- Prefer named parameters and expressions ("width/2") so the model stays editable.`,
  `- Emit the smallest COMPLETE batch that makes visible progress, then stop. Do not narrate outside the block.`,
  `- If you receive ERROR lines, read them, correct, and emit a fixed block.`,
].join("\n");

// Turn 0: the block the user copies and pastes into their chatbot.
export function buildInitialPrompt(userPrompt: string): string {
  return [
    SYSTEM + unitNote(),
    ``,
    PROTOCOL_SPEC,
    ``,
    `## Tools`,
    renderToolCatalog(),
    ``,
    `## Current CAD state`,
    stateBlock(),
    ``,
    `## User request`,
    userPrompt,
  ].join("\n");
}

// After each Apply: the offline analogue of an API `tool_result` turn — result
// lines plus the refreshed state, for the user to paste back to continue.
export function buildContinuationPrompt(resultLines: string[]): string {
  return [
    `## Result of your last batch`,
    ...resultLines.map((l) => `- ${l}`),
    ``,
    `## Updated CAD state`,
    stateBlock(),
    ``,
    `Continue with the next \`ffcall\` block. If the request is now fully satisfied, reply with a header line whose "status" is "done" (and no further calls).`,
  ].join("\n");
}

// --- Parsing ----------------------------------------------------------------

const SMART_QUOTES = /[“”]/g;
const SMART_APOS = /[‘’]/g;

// Extract the JSONL body: prefer a ```ffcall fence, fall back to the last
// generic fenced block, last resort the whole paste.
function extractBody(raw: string): string {
  const txt = raw.replace(SMART_QUOTES, '"').replace(SMART_APOS, "'");
  const tagged = txt.match(/```ffcall\s*\n([\s\S]*?)```/i);
  if (tagged) return tagged[1];
  // Last generic fence (chatbots sometimes drop or change the language tag).
  const fences = [...txt.matchAll(/```[a-z]*\s*\n([\s\S]*?)```/gi)];
  if (fences.length) return fences[fences.length - 1][1];
  return txt;
}

export function parseFFCall(raw: string): ParseResult {
  const body = extractBody(raw);
  const rawLines = body
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("//"));

  const warnings: string[] = [];
  const calls: ParsedCall[] = [];
  let status: "continue" | "done" | null = null;
  let note: string | undefined;

  for (const line of rawLines) {
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      warnings.push(`Skipped unparseable line: ${line.slice(0, 80)}`);
      continue;
    }
    if (obj && typeof obj === "object" && obj.protocol) {
      if (typeof obj.protocol === "string" && obj.protocol !== FFCALL_VERSION) {
        return { ok: false, error: `Protocol ${FFCALL_VERSION} required, got "${obj.protocol}".` };
      }
      status = obj.status === "done" ? "done" : "continue";
      note = typeof obj.note === "string" ? obj.note : undefined;
      continue;
    }
    if (obj && typeof obj.call === "string") {
      calls.push({ call: obj.call, input: obj.input ?? {} });
      continue;
    }
    warnings.push(`Skipped line without "call": ${line.slice(0, 80)}`);
  }

  if (status === null && calls.length === 0) {
    return { ok: false, error: "No ffcall block found. Re-copy the chatbot's whole reply." };
  }
  return { ok: true, batch: { status: status ?? "continue", note, calls, warnings } };
}

// Resolve "$N" string values against ids created earlier in this batch.
// created[N-1] holds the createdId of the Nth executed call (1-based).
function resolveRefs(input: any, created: string[]): any {
  if (typeof input === "string") {
    const m = /^\$(\d+)$/.exec(input);
    if (m) return created[+m[1] - 1] ?? input; // unresolved -> leave literal, kernel errors clearly
    return input;
  }
  if (Array.isArray(input)) return input.map((v) => resolveRefs(v, created));
  if (input && typeof input === "object") {
    const out: any = {};
    for (const k of Object.keys(input)) out[k] = resolveRefs(input[k], created);
    return out;
  }
  return input;
}

// --- Applying ---------------------------------------------------------------

// Parse + execute one pasted batch against the command bus. Never throws;
// every failure becomes a `nextPrompt` the user can paste straight back.
export async function applyPaste(
  raw: string,
  onEvent: (e: AgentEvent) => void,
): Promise<ApplyReport> {
  const parsed = parseFFCall(raw);
  if (!parsed.ok) {
    onEvent({ type: "error", text: parsed.error });
    return {
      lines: [parsed.error],
      hadError: true,
      status: "continue",
      nextPrompt: buildContinuationPrompt([`PARSE ERROR: ${parsed.error}`]),
    };
  }

  const { calls, status, warnings } = parsed.batch;
  for (const w of warnings) onEvent({ type: "error", text: w });

  // One undo entry per pasted batch: executeTool dispatches with { group: true },
  // and beginGroup() opens a fresh group so this whole Apply is one Undo.
  store.beginGroup();

  const created: string[] = [];
  const lines: string[] = [...warnings];
  let hadError = warnings.length > 0;

  for (let i = 0; i < calls.length; i++) {
    const c = calls[i];
    const input = resolveRefs(c.input, created);
    onEvent({ type: "tool", tool: c.call, input });
    let text: string;
    let createdId: string | undefined;
    let ok: boolean;
    try {
      const o = await executeTool(c.call, input);
      text = o.text;
      ok = o.ok;
      createdId = o.createdId;
    } catch (e: any) {
      text = `ERROR: ${e?.message || e}`;
      ok = false;
    }
    created[i] = createdId ?? "";
    if (!ok) hadError = true;
    const line = `#${i + 1} ${c.call}: ${text}`;
    lines.push(line);
    onEvent({ type: "tool", tool: c.call, input, result: text });
  }

  // Refresh the viewport, exactly like the API loop does each turn.
  await store.runEval();

  const nextPrompt =
    hadError || status === "continue" ? buildContinuationPrompt(lines) : undefined;
  return { lines, hadError, status, nextPrompt };
}

// --- Clipboard helper (write only; paste-in uses a textarea in the UI) ------

export async function copyText(s: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(s);
    return true;
  } catch {
    // Fallback for permission-restricted contexts.
    try {
      const ta = document.createElement("textarea");
      ta.value = s;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}
