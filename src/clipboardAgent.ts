// ---------------------------------------------------------------------------
// ClipBundle — clipboard-driven agent engine (the `ffcall/1` protocol).
//
// Idea: drive an app's command bus with an LLM WITHOUT an API key or any
// metered/scriptable call to a model provider. The human is the transport:
//
//     buildInitialPrompt(req)  ->  user copies, pastes into a FREE web chatbot
//        chatbot reply (one ```ffcall block of JSON Lines)
//     applyPaste(reply)        ->  parsed + executed against the host command bus
//        -> auto-builds the next "continue" block (results + fresh state)
//     ...user pastes that back to the chatbot, repeat until status:"done".
//
// This is a generalised version of FusionForge's clipboardMode.ts: instead of
// importing app globals it takes a `ClipHost` (see host.ts), so it drops into
// any app that has a single command bus.
//
// Why a custom protocol instead of the model's native tool-use? A pasted web
// chat has no tool_use/tool_result ids and no function-calling channel. `ffcall`
// recreates exactly the two things tool-use gives you, in plain text:
//   1. a machine-parseable list of calls (one JSON object per line), and
//   2. a way to reference an id a previous call just minted ("$N"), since the
//      model cannot see ids it hasn't been told about yet.
// ---------------------------------------------------------------------------
import type { ClipHost, AgentEvent } from "./host";

export const FFCALL_VERSION = "ffcall/1";

// One tool call as the chatbot emits it (mirrors an API `tool_use` block).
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

// =========================================================================
// Prompt building
// =========================================================================

// Render the host's live tool list as a compact protocol catalog. Adding a tool
// to host.tools() automatically surfaces it here — no second catalog to keep.
export function renderToolCatalog(host: ClipHost): string {
  return host.tools().map((t) => {
    const props = t.input_schema?.properties ?? {};
    const required: string[] = t.input_schema?.required ?? [];
    const args = Object.keys(props)
      .map((k) => (required.includes(k) ? k : `${k}?`))
      .join(", ");
    return `- ${t.name}(${args})\n    ${t.description}`;
  }).join("\n");
}

function stateBlock(host: ClipHost): string {
  return JSON.stringify(host.stateSummary() ?? { note: "empty state" });
}

const PROTOCOL_SPEC = [
  `## Response protocol (MANDATORY)`,
  `Reply with EXACTLY ONE fenced code block tagged \`ffcall\`. Inside it, use JSON Lines (one JSON object per line). No prose inside the block.`,
  `1. First line is the header: {"protocol":"${FFCALL_VERSION}","status":"continue","note":"<short summary>"}`,
  `2. Then one line per tool call: {"call":"<tool_name>","input":{ ... }}`,
  `3. Set "status":"done" in the header when the user's request is fully satisfied; otherwise "continue".`,
  ``,
  `Rules:`,
  `- Use "$N" (1-based) as a value to reference the id created by the Nth EARLIER call line in THIS block. References point BACKWARD only: a call may use "$1".."$K" where K is its own position minus one. Example: a call at line #3 that needs the id from call #2 passes {"some_id":"$2"}.`,
  `- To reference an object from a PREVIOUS batch, copy its literal id from the [id=...] tag shown in that batch's result lines (e.g. [id=t1] -> use "t1").`,
  `- Prefer ONE self-contained batch that chains its own ids with "$N" over many tiny batches: every batch boundary is a manual copy/paste round-trip for the human, so do as much as you safely can per block. Split only when you genuinely need to see a result before deciding the next step.`,
  `- If you receive ERROR lines, read them, correct, and emit a fixed block. ERROR lines name the exact problem (unknown tool, missing arg, unresolved $N).`,
].join("\n");

// Turn 0: the block the user copies and pastes into their chatbot.
export function buildInitialPrompt(host: ClipHost, userPrompt: string): string {
  return [
    host.system(),
    ``,
    PROTOCOL_SPEC,
    ``,
    `## Tools`,
    renderToolCatalog(host),
    ``,
    `## Current state`,
    stateBlock(host),
    ``,
    `## User request`,
    userPrompt,
  ].join("\n");
}

// After each Apply: the offline analogue of an API `tool_result` turn — result
// lines plus refreshed state, for the user to paste back to continue.
export function buildContinuationPrompt(host: ClipHost, resultLines: string[]): string {
  return [
    `## Result of your last batch`,
    ...resultLines.map((l) => `- ${l}`),
    ``,
    `## Updated state`,
    stateBlock(host),
    ``,
    `Continue with the next \`ffcall\` block. If the request is now fully satisfied, reply with a header line whose "status" is "done" (and no further calls).`,
  ].join("\n");
}

// =========================================================================
// Parsing
// =========================================================================

const SMART_QUOTES = /[“”]/g;
const SMART_APOS = /[‘’]/g;

// Extract the JSONL body. Chatbots routinely wrap, re-tag, drop, or truncate the
// fence, so we try, in order:
//   1. a closed ```ffcall fence (the happy path),
//   2. an UNCLOSED ```ffcall fence — a truncated paste — taking everything after it,
//   3. among generic ``` fences, the last one whose content actually looks like an
//      ffcall block ("protocol"/"call"), so an explanatory ```json example block
//      after the real one doesn't win on position alone,
//   4. the last generic fence,
//   5. the whole paste.
function extractBody(raw: string): string {
  const txt = raw.replace(SMART_QUOTES, '"').replace(SMART_APOS, "'");
  const tagged = txt.match(/```ffcall[^\n]*\n([\s\S]*?)```/i);
  if (tagged) return tagged[1];
  const openTag = txt.match(/```ffcall[^\n]*\n([\s\S]*)$/i);
  if (openTag) return openTag[1];
  const fences = [...txt.matchAll(/```[a-z0-9]*\s*\n([\s\S]*?)```/gi)].map((m) => m[1]);
  if (fences.length) {
    const looksLikeFfcall = fences.filter((f) => /"protocol"|"call"/.test(f));
    if (looksLikeFfcall.length) return looksLikeFfcall[looksLikeFfcall.length - 1];
    return fences[fences.length - 1];
  }
  return txt;
}

// Drop whole-line `//` comments without touching `//` inside string values.
function stripLineComments(body: string): string {
  return body
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");
}

// Split a body into top-level `{...}` substrings by brace-matching, ignoring
// braces inside strings. This recovers PRETTY-PRINTED JSON (objects spread over
// many lines) and objects inside a JSON array — both of which the old
// one-object-per-physical-line parser silently dropped, turning the whole batch
// into "No ffcall block found".
function splitJsonObjects(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          out.push(body.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return out;
}

interface Collected {
  status: "continue" | "done" | null;
  note?: string;
  calls: ParsedCall[];
  warnings: string[];
  protocolError?: string;
}

// Parse a list of candidate JSON chunks into header/calls, tolerating a single
// trailing comma (`{"a":1,}` / `[1,]`) which chatbots emit constantly.
function collect(chunks: string[]): Collected {
  const warnings: string[] = [];
  const calls: ParsedCall[] = [];
  let status: "continue" | "done" | null = null;
  let note: string | undefined;
  let protocolError: string | undefined;

  for (const chunk of chunks) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    let obj: any;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      try {
        obj = JSON.parse(trimmed.replace(/,(\s*[}\]])/g, "$1")); // strip trailing comma
      } catch {
        warnings.push(`Skipped unparseable: ${trimmed.replace(/\s+/g, " ").slice(0, 80)}`);
        continue;
      }
    }
    if (obj && typeof obj === "object" && obj.protocol) {
      if (typeof obj.protocol === "string" && obj.protocol !== FFCALL_VERSION) {
        protocolError = `Protocol ${FFCALL_VERSION} required, got "${obj.protocol}".`;
        continue;
      }
      status = obj.status === "done" ? "done" : "continue";
      note = typeof obj.note === "string" ? obj.note : undefined;
      continue;
    }
    if (obj && typeof obj.call === "string") {
      calls.push({ call: obj.call, input: obj.input ?? {} });
      continue;
    }
    warnings.push(`Skipped object without "call": ${trimmed.replace(/\s+/g, " ").slice(0, 80)}`);
  }
  return { status, note, calls, warnings, protocolError };
}

export function parseFFCall(raw: string): ParseResult {
  const body = stripLineComments(extractBody(raw));

  // Two independent extractions: physical lines (JSONL) and brace-matched objects
  // (pretty-printed / arrays). Whichever recovers MORE real content wins; ties go
  // to the line view so a stray unbalanced brace in prose can't swallow good
  // JSONL calls.
  const viaLines = collect(body.split("\n").map((l) => l.trim()).filter(Boolean));
  const viaBraces = collect(splitJsonObjects(body));
  const score = (c: Collected) => (c.status !== null ? 1 : 0) + c.calls.length;
  const chosen = score(viaBraces) > score(viaLines) ? viaBraces : viaLines;

  if (chosen.protocolError) return { ok: false, error: chosen.protocolError };
  if (chosen.status === null && chosen.calls.length === 0) {
    return { ok: false, error: "No ffcall block found. Re-copy the chatbot's whole reply." };
  }
  return {
    ok: true,
    batch: {
      status: chosen.status ?? "continue",
      note: chosen.note,
      calls: chosen.calls,
      warnings: chosen.warnings,
    },
  };
}

// Resolve "$N" string values against ids created earlier in this batch.
// created[N-1] holds the createdId of the Nth executed call (1-based).
//
// `available` is how many calls precede the one being resolved (their createdIds
// already sit in `created`). A "$N" with N>available is a forward/self reference
// the model cannot satisfy; one whose slot is empty points at a call that minted
// no id. Both stay LITERAL and push a precise warning so the model self-corrects
// instead of silently receiving "" (the old `?? input` let an empty-string slot
// resolve to "", which read back as a vanished id).
export function resolveRefs(
  input: any,
  created: string[],
  available: number,
  warns: string[],
): any {
  if (typeof input === "string") {
    const m = /^\$(\d+)$/.exec(input);
    if (m) {
      const n = +m[1];
      if (n < 1 || n > available) {
        warns.push(
          `${input} references call #${n}, but only #1..#${available} precede this call — left literal.`,
        );
        return input;
      }
      const v = created[n - 1];
      if (!v) {
        warns.push(`${input} resolved empty — call #${n} returned no id — left literal.`);
        return input;
      }
      return v;
    }
    return input;
  }
  if (Array.isArray(input)) return input.map((v) => resolveRefs(v, created, available, warns));
  if (input && typeof input === "object") {
    const out: any = {};
    for (const k of Object.keys(input)) out[k] = resolveRefs(input[k], created, available, warns);
    return out;
  }
  return input;
}

// =========================================================================
// Pre-flight validation — give the clipboard backend the tool/arg checks the
// API backend gets for free, turning a hallucinated tool or missing arg into a
// precise, self-correcting ERROR line instead of a downstream crash.
// =========================================================================

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const d: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) d[i][0] = i;
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i][j - 1] + 1,
        d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return d[m][n];
}

export interface CallValidation {
  // Fatal: the call cannot run as written (unknown tool, missing required arg).
  error: string | null;
  // Non-fatal: surfaced to the model but the call still executes.
  warnings: string[];
}

// Validate one call against the live catalog. Hard-fails ONLY on unknown tool
// and missing required args (the two that reliably break execution); unknown
// extra args are a non-fatal warning so a lenient host can still accept them.
export function validateCall(host: ClipHost, call: string, input: any): CallValidation {
  const tools = host.tools();
  const def = tools.find((t) => t.name === call);
  if (!def) {
    const names = tools.map((t) => t.name);
    const near = names
      .map((n) => [n, levenshtein(n, call)] as const)
      .filter(([, dist]) => dist <= 2)
      .sort((a, b) => a[1] - b[1])
      .map(([n]) => n);
    const hint = near.length
      ? ` Did you mean: ${near.join(", ")}?`
      : ` Valid tools: ${names.join(", ") || "(none)"}.`;
    return { error: `unknown tool "${call}".${hint}`, warnings: [] };
  }

  const schema = def.input_schema ?? {};
  const props: Record<string, any> = schema.properties ?? {};
  const required: string[] = schema.required ?? [];
  const obj = input && typeof input === "object" && !Array.isArray(input) ? input : {};

  const missing = required.filter((k) => obj[k] === undefined);
  if (missing.length) {
    const expected = Object.keys(props).join(", ") || "(none)";
    return {
      error: `missing required arg(s): ${missing.join(", ")} (expected: ${expected}).`,
      warnings: [],
    };
  }

  const warnings: string[] = [];
  const allowExtra = schema.additionalProperties === true || Object.keys(props).length === 0;
  if (!allowExtra) {
    const unknown = Object.keys(obj).filter((k) => !(k in props));
    if (unknown.length) {
      warnings.push(
        `unknown arg(s): ${unknown.join(", ")} (valid: ${Object.keys(props).join(", ")}).`,
      );
    }
  }
  return { error: null, warnings };
}

// =========================================================================
// Applying
// =========================================================================

// Parse + execute one pasted batch against the host command bus. Never throws;
// every failure becomes a `nextPrompt` the user can paste straight back so the
// model self-corrects.
export async function applyPaste(
  host: ClipHost,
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
      nextPrompt: buildContinuationPrompt(host, [`PARSE ERROR: ${parsed.error}`]),
    };
  }

  const { calls, status, note, warnings } = parsed.batch;
  for (const w of warnings) onEvent({ type: "error", text: w });
  // Surface the model's own plan summary so the human-in-the-loop can catch a
  // wrong turn early (previously parsed then dropped).
  if (note) onEvent({ type: "thinking", text: note });

  // One undo entry per pasted batch.
  host.beginGroup?.();

  const created: string[] = [];
  const lines: string[] = [...warnings];
  let hadError = warnings.length > 0;

  for (let i = 0; i < calls.length; i++) {
    const c = calls[i];

    // Pre-flight against the live catalog before touching the host. A bad call
    // becomes an ERROR line and is skipped; the rest of the batch still runs.
    const v = validateCall(host, c.call, c.input);
    for (const w of v.warnings) {
      const line = `#${i + 1} ${c.call}: WARN: ${w}`;
      lines.push(line);
      onEvent({ type: "error", text: line });
    }
    if (v.error) {
      hadError = true;
      created[i] = "";
      const line = `#${i + 1} ${c.call}: ERROR: ${v.error}`;
      lines.push(line);
      onEvent({ type: "error", text: line });
      continue;
    }

    // Resolve "$N" backward-refs; unresolved ones warn and stay literal.
    const refWarns: string[] = [];
    const input = resolveRefs(c.input, created, i, refWarns);
    for (const w of refWarns) {
      const line = `#${i + 1} ${c.call}: WARN: ${w}`;
      lines.push(line);
      onEvent({ type: "error", text: line });
    }

    onEvent({ type: "tool", tool: c.call, input });
    let text: string;
    let createdId: string | undefined;
    let ok: boolean;
    try {
      const o = await host.executeTool(c.call, input);
      text = o.text;
      ok = o.ok;
      createdId = o.createdId;
    } catch (e: any) {
      text = `ERROR: ${e?.message || e}`;
      ok = false;
    }
    created[i] = createdId ?? "";
    if (!ok) hadError = true;
    // Echo any minted id in a stable, greppable tag so the model can reference
    // it next batch regardless of how the host phrased `text`.
    const idTag = createdId ? ` [id=${createdId}]` : "";
    const line = `#${i + 1} ${c.call}: ${text}${idTag}`;
    lines.push(line);
    onEvent({ type: "tool", tool: c.call, input, result: text });
  }

  // Refresh the view, exactly like the API loop does each turn.
  await host.runEval?.();

  const nextPrompt =
    hadError || status === "continue" ? buildContinuationPrompt(host, lines) : undefined;
  return { lines, hadError, status, nextPrompt };
}

// =========================================================================
// Clipboard helper (write only; paste-in uses a textarea in the UI)
// =========================================================================

// Browser-first, but feature-detected so importing this module in Node (tests,
// CLI, Electron main) no longer throws ReferenceError on `navigator`/`document`.
// A non-browser host should inject its own transport and ignore this; it returns
// false rather than crashing when no clipboard is reachable.
export async function copyText(s: string): Promise<boolean> {
  const nav: any = typeof navigator !== "undefined" ? navigator : undefined;
  if (nav?.clipboard?.writeText) {
    try {
      await nav.clipboard.writeText(s);
      return true;
    } catch {
      // fall through to the execCommand path
    }
  }
  const doc: any = typeof document !== "undefined" ? document : undefined;
  if (doc?.createElement && doc?.body) {
    try {
      const ta = doc.createElement("textarea");
      ta.value = s;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      doc.body.appendChild(ta);
      ta.select();
      const ok = doc.execCommand("copy");
      doc.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
  return false;
}

// =========================================================================
// ClipSession — optional stateful wrapper
//
// The pure functions above are deliberately stateless. ClipSession bundles the
// bookkeeping every integrator would otherwise hand-roll: turn counting with a
// runaway guard (the raw loop has none; the native-API sibling caps at 24), a
// replayable transcript, and a clearer terminal signal (`done` vs the model
// *claiming* done while a call errored). Advanced users can keep calling the
// pure functions directly.
// =========================================================================

export interface ClipTurn {
  role: "user" | "model";
  text: string;
}

export interface ClipSessionReport extends ApplyReport {
  turn: number;
  // status==="done" AND no error — the request is genuinely finished.
  done: boolean;
  // status==="done" but a call errored — the engine keeps a continuation so the
  // model can fix it; surface this so the UI can say "model said done but a call
  // failed — paste the continuation to let it correct itself."
  modelClaimedDone: boolean;
  // true when this paste was the SAME batch as the previous one and was ignored
  // (the prior report is re-offered). Pass { force: true } to apply it anyway.
  duplicate: boolean;
}

export interface ClipSession {
  start(userPrompt: string): string;
  apply(
    raw: string,
    onEvent?: (e: AgentEvent) => void,
    opts?: { force?: boolean },
  ): Promise<ClipSessionReport>;
  readonly turn: number;
  readonly transcript: ReadonlyArray<ClipTurn>;
}

// Canonical fingerprint of a pasted batch (status + ordered calls), so an
// accidental re-paste is caught regardless of whitespace, fence, or note edits.
// Returns null when the paste doesn't parse (nothing to dedupe against).
function batchSignature(raw: string): string | null {
  const p = parseFFCall(raw);
  if (!p.ok) return null;
  return JSON.stringify({ status: p.batch.status, calls: p.batch.calls });
}

export function createClipSession(host: ClipHost, opts: { maxTurns?: number } = {}): ClipSession {
  const maxTurns = opts.maxTurns ?? 24;
  let turn = 0;
  const transcript: ClipTurn[] = [];
  let lastSig: string | null = null;
  let lastReport: ClipSessionReport | null = null;

  return {
    get turn() {
      return turn;
    },
    get transcript() {
      return transcript;
    },
    start(userPrompt: string): string {
      turn = 0;
      transcript.length = 0;
      lastSig = null;
      lastReport = null;
      transcript.push({ role: "user", text: userPrompt });
      return buildInitialPrompt(host, userPrompt);
    },
    async apply(raw, onEvent = () => {}, applyOpts = {}): Promise<ClipSessionReport> {
      transcript.push({ role: "model", text: raw });

      // Double-apply guard: pasting the same model reply twice (a stray re-click,
      // or pasting the continuation back into the chatbot then back again) would
      // re-run every create and silently duplicate state. Catch it before it does
      // and re-offer the previous result instead of executing again.
      const sig = batchSignature(raw);
      if (!applyOpts.force && sig !== null && sig === lastSig && lastReport) {
        const msg =
          "Duplicate paste ignored: identical to the batch you just applied. Pass { force: true } to re-run it.";
        onEvent({ type: "error", text: msg });
        return { ...lastReport, duplicate: true };
      }

      turn += 1;
      if (turn > maxTurns) {
        const msg = `Stopped: reached maxTurns=${maxTurns} without a clean "done" — guarding against a runaway paste loop.`;
        onEvent({ type: "error", text: msg });
        return {
          lines: [msg],
          hadError: true,
          status: "continue",
          nextPrompt: undefined,
          turn,
          done: false,
          modelClaimedDone: false,
          duplicate: false,
        };
      }

      const rep = await applyPaste(host, raw, onEvent);
      if (rep.nextPrompt) transcript.push({ role: "user", text: rep.nextPrompt });
      const sessionRep: ClipSessionReport = {
        ...rep,
        turn,
        done: rep.status === "done" && !rep.hadError,
        modelClaimedDone: rep.status === "done" && rep.hadError,
        duplicate: false,
      };
      if (sig !== null) {
        lastSig = sig;
        lastReport = sessionRep;
      }
      return sessionRep;
    },
  };
}
