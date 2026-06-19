# Porting ClipBundle into a new app

ClipBundle works in any TypeScript/JavaScript app whose actions go through a
single command/dispatch layer. Wiring it up is mostly writing one `ClipHost`.

## Prerequisites

- A **single command bus** (or any function) that performs your app's actions
  and returns success/failure — ideally also the id of anything it creates.
- A browser context (the clipboard helper uses `navigator.clipboard` with a
  `document.execCommand` fallback). For non-browser hosts, replace `copyText`
  with your own transport.

## Step 1 — Copy the module

Copy `clipbundle/src/{host.ts,clipboardAgent.ts}` into your project (e.g.
`src/clip/`). `exampleHost.ts` is a template you can delete after.

## Step 2 — Define your tool catalog

Each tool is a `ToolDef`: `name`, `description`, and a JSON-Schema
`input_schema`. Keep descriptions action-oriented and mention when a tool
returns an id (so the model knows it can use `$N`).

```ts
const TOOLS: ToolDef[] = [
  { name: "create_thing", description: "Create a thing; returns its id.",
    input_schema: { type: "object", properties: { label: { type: "string" } }, required: ["label"] } },
  // ...
];
```

If you also run an API backend, reuse this *same* array as the Anthropic
Messages API `tools` parameter — one catalog, both transports.

## Step 3 — Implement `executeTool`

Map each tool name to a command-bus call. **Return, never throw** for ordinary
failures, and surface `createdId` so `$N` chaining works.

```ts
async function executeTool(name: string, input: any): Promise<ToolOutcome> {
  switch (name) {
    case "create_thing": {
      const r = bus.dispatch({ op: "createThing", label: input.label });
      return r.ok
        ? { ok: true, text: `Created ${r.createdId}.`, createdId: r.createdId }
        : { ok: false, text: `ERROR: ${r.error}` };
    }
    default: return { ok: false, text: `ERROR: unknown tool ${name}` };
  }
}
```

## Step 4 — Assemble the `ClipHost`

```ts
const host: ClipHost = {
  tools: () => TOOLS,
  executeTool,
  system: () => "You are the agent inside <app>. Use the tools to ...",
  stateSummary: () => bus.snapshot(),   // small JSON: ids, names, key fields, lastError
  beginGroup: () => bus.beginGroup(),   // optional
  runEval: () => bus.reRender(),        // optional
};
```

Keep `stateSummary()` **small** — it is embedded on every turn. Include exactly
what the model needs to address existing objects (ids/names), key dimensions or
fields, and the last error if any.

## Step 5 — Wire the UI

Three buttons and a paste box. Full HTML/CSS/event reference is in
[`reference/ui-wiring.md`](../reference/ui-wiring.md). The essential calls:

```ts
import { buildInitialPrompt, applyPaste, copyText } from "./clip/clipboardAgent";

// ① Copy prompt
copyBtn.onclick = async () =>
  copyText(buildInitialPrompt(host, requestBox.value.trim()));

// ③ Apply the pasted reply, then auto-copy the continuation
applyBtn.onclick = async () => {
  const rep = await applyPaste(host, pasteBox.value.trim(), logEvent);
  if (rep.status === "done" && !rep.hadError) logEvent({ type: "done" });
  else if (rep.nextPrompt) await copyText(rep.nextPrompt);  // user pastes it back
  pasteBox.value = "";
};

function logEvent(e) { /* render e.type/tool/result/text into a log list */ }
```

That's the whole loop: Copy → (user pastes into chatbot, pastes reply back) →
Apply → continuation auto-copied → repeat until `status:"done"`.

## Step 6 — Test the round trip

1. Type a multi-step request that requires creating then operating on an object
   (this exercises `$N`).
2. Copy the prompt, paste into Claude.ai/ChatGPT/Gemini, copy the reply, Apply.
3. Confirm the action happened and a continuation was copied.
4. Force an error (ask for something invalid) and confirm the `ERROR:` line
   rides back in the continuation and the next paste corrects it.
5. Confirm one Apply is one undo.

The reference app verified exactly this end-to-end (a "50×30×10 plate, 6mm
center hole" producing a kernel-confirmed cut volume, with `$N` resolved and
both the `continue` and `done` paths working).

## Common adaptations

- **No browser / different transport.** Replace `copyText` and the paste box
  with your channel (a file, a socket, an editor buffer). The engine is pure.
- **No undo / no render step.** Omit `beginGroup`/`runEval`; they're optional.
- **Huge state.** Don't dump everything in `stateSummary()`; summarise. If the
  model needs detail, expose a `get_state`/`describe` tool it can call on demand.
- **Multiple object kinds for `$N`.** `createdId` is a single string per call;
  if a call creates several ids, return the primary one and let the model
  reference the others by name via `stateSummary()`.

## Pitfalls

- **Throwing from `executeTool`.** It's caught, but you lose your nice message;
  prefer returning `{ ok:false, text:"ERROR: ..." }`.
- **Drifting prompt catalog.** Don't hand-write a tool list in your system
  prompt — let `renderToolCatalog` derive it from `tools()`.
- **Forgetting `createdId`.** Then `$N` resolves to empty and chained calls
  fail; always return the id of anything you create.
- **Automating the chatbot.** Don't. ClipBundle only touches the clipboard; the
  user pastes by hand through the official web app. Scripting a chat service
  violates its ToS and is explicitly out of scope.
