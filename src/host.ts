// ---------------------------------------------------------------------------
// ClipBundle host contract.
//
// ClipBundle is application-agnostic. To drop it into a project you implement
// ONE object — a `ClipHost` — that exposes your app's command surface. The
// protocol engine (clipboardAgent.ts) never touches your domain types; it only
// ever calls back through this interface.
//
// In the reference app (FusionForge) the host is backed by a Redux-like store:
//   - TOOLS / executeTool live in src/agent/tools.ts (thin wrappers over store.dispatch)
//   - system + stateSummary read from the document store
//   - beginGroup / runEval are store methods (undo grouping + re-evaluate)
// Any app with a single command bus can satisfy this in ~20 lines.
// ---------------------------------------------------------------------------

// One tool the agent may call. `input_schema` is a JSON Schema object; it is
// rendered into the prompt catalog AND (re)usable verbatim as the Anthropic
// Messages API `tools` array, so a single definition powers both backends.
export interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, any>;
}

// Result of executing one tool call.
//   text      — the human/LLM-readable result line (logged AND fed back to the model)
//   ok        — false marks a failure; the engine surfaces it and asks for a fix
//   createdId — if this call minted a new object id, return it so later calls in
//               the SAME batch can reference it via the "$N" placeholder
export interface ToolOutcome {
  text: string;
  ok: boolean;
  createdId?: string;
}

// Events streamed to the UI as a batch is applied. Mirror of the API backend's
// event shape so one renderer serves both.
export interface AgentEvent {
  type: "thinking" | "tool" | "text" | "done" | "error";
  text?: string;
  tool?: string;
  input?: any;
  result?: string;
}

// The single object an integrating app must provide.
export interface ClipHost {
  // The live tool catalog. Add a tool here and it appears in the prompt
  // automatically — there is no second catalog to maintain.
  tools(): ToolDef[];

  // Execute one tool call against your command bus. Must never throw for
  // ordinary failures — return { ok: false, text: "ERROR: ..." } instead.
  executeTool(name: string, input: any): Promise<ToolOutcome>;

  // The system / role preamble for the model (who it is, how to behave).
  system(): string;

  // A compact JSON-serialisable snapshot of current app state, embedded in the
  // prompt so the model can see what exists. Keep it small (names, ids, key
  // dimensions, lastError) — it is sent every turn.
  stateSummary(): unknown;

  // Open a fresh undo group so one applied paste = one undo. Optional.
  beginGroup?(): void;

  // Re-evaluate / re-render after a batch so the view reflects the edits.
  // Optional; called once at the end of each apply.
  runEval?(): Promise<void> | void;
}
