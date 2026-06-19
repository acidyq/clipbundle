# Architecture

ClipBundle is one engine module plus a one-object host contract. This doc
explains how the pieces fit, why the design holds up, and how it relates to a
conventional API agent.

---

## The big idea: two backends, one tool surface

The breakthrough in the source app (FusionForge) is that an AI agent and the UI
share a **single command bus**, and the clipboard backend and the API backend
share a **single tool catalog + executor**. Nothing about the model's transport
leaks into the domain.

```
                       ┌──────────────────────────────┐
   UI buttons ───────► │      command bus (store)      │ ◄─────── both agent
                       │  dispatch / beginGroup / eval  │          backends
                       └───────────────▲────────────────┘
                                       │
                          executeTool(name, input)            ← ONE executor
                          TOOLS: ToolDef[]                    ← ONE catalog
                                       │
                ┌──────────────────────┴───────────────────────┐
                ▼                                               ▼
        API backend (agentLoop.ts)               clipboard backend (clipboardAgent.ts)
        fetch → Claude Messages API              human pastes through a free web chatbot
        native tool_use / tool_result            ffcall/1 over the clipboard
```

Because both backends call the *same* `executeTool` over the *same* catalog:

- a tool added once is instantly available to both;
- behaviour is identical regardless of how the model was reached;
- the API backend is the "reference implementation" the clipboard backend
  imitates in plain text.

ClipBundle packages the **clipboard backend** generically. Your app supplies the
command bus and catalog via the `ClipHost` contract.

---

## Module map (`src/`)

### `host.ts` — the contract

Defines `ClipHost` and the shared value types (`ToolDef`, `ToolOutcome`,
`AgentEvent`). This is the *entire* coupling surface. You implement:

| member             | required | purpose                                                    |
| ------------------ | -------- | ---------------------------------------------------------- |
| `tools()`          | yes      | live tool catalog → rendered into the prompt               |
| `executeTool()`    | yes      | run one call against your command bus; return `ToolOutcome` |
| `system()`         | yes      | the model's role/preamble                                  |
| `stateSummary()`   | yes      | small JSON snapshot embedded every turn                    |
| `beginGroup?()`    | no       | open one undo group per applied batch                      |
| `runEval?()`       | no       | re-evaluate / re-render after a batch                      |

`ToolOutcome` is `{ text, ok, createdId? }`:
- `text` — the result line logged *and* fed back to the model;
- `ok` — `false` marks failure, surfaced for self-correction;
- `createdId` — feeds the `$N` resolver for later calls in the same batch.

### `clipboardAgent.ts` — the engine

Pure functions, no app globals. Three concerns:

1. **Prompt building** — `renderToolCatalog`, `buildInitialPrompt`,
   `buildContinuationPrompt`. Catalog and state are derived from the host, so
   there is never a second catalog to maintain.
2. **Parsing** — `parseFFCall` (+ internal `extractBody`, `resolveRefs`).
   Tolerant by design (see PROTOCOL.md §3).
3. **Applying** — `applyPaste` orchestrates parse → group → execute (with `$N`
   resolution) → eval → continuation. Plus `copyText`, the write-only clipboard
   helper with an `execCommand` fallback.

### `exampleHost.ts`

A 40-line todo-list host that satisfies the whole contract, including a
`createdId` so `$N` chaining is demonstrable. Use it as the template.

---

## Data flow of one full request

```
user types request
   │
   ▼
buildInitialPrompt(host, req)         system + protocol + catalog + state + request
   │  copyText → clipboard
   ▼
[user pastes into free web chatbot, copies the ffcall reply]
   │
   ▼
applyPaste(host, reply, onEvent)
   ├─ parseFFCall                      tolerant JSONL extraction
   ├─ host.beginGroup?()               one undo entry
   ├─ for each call:
   │     resolveRefs($N → createdId)
   │     host.executeTool(call,input)  → { text, ok, createdId }
   │     record createdId, push result line, emit tool events
   ├─ host.runEval?()                  refresh the view
   └─ if continue||error:
         buildContinuationPrompt       results + fresh state  → nextPrompt
   │  copyText(nextPrompt) → clipboard
   ▼
[user pastes continuation back] ── repeat until header status:"done"
```

---

## Why each decision

- **Render the catalog from the live tools.** Eliminates prompt/runtime drift —
  the #1 way hand-written tool prompts rot.
- **`$N` instead of ids the model invents.** A pasted chat has no `tool_use_id`
  plumbing; letting the model name a not-yet-existing id is the only way to
  chain "create X, then operate on X" in a single batch. Resolution is local and
  positional, so it can't be spoofed by the model guessing an id.
- **Errors as continuation data.** Treating failures as text the model reads
  next turn turns the human-in-the-loop transport into a self-correcting loop
  without any special error channel.
- **One paste = one undo.** Matches user mental model ("undo that AI step") and
  keeps the history clean despite multi-call batches.
- **Tolerant parser.** The transport is a consumer chatbot that wraps, re-tags,
  and smart-quotes output; strictness would make it brittle in exactly the cases
  that matter.
- **Optional `beginGroup`/`runEval`.** Apps without undo or a render step still
  work; the engine no-ops them.

---

## Relationship to the API backend (`reference/agentLoop.ts`)

The API backend is worth reading because the clipboard backend is its plain-text
mirror:

| concern         | API backend                        | clipboard backend                         |
| --------------- | ---------------------------------- | ----------------------------------------- |
| transport       | `fetch` to Messages API            | human copy/paste via free web chatbot     |
| tool calls      | native `tool_use` blocks           | `ffcall` JSON Lines                       |
| tool results    | `tool_result` with `tool_use_id`   | continuation block (`#i call: text` lines) |
| id references   | model sees ids in prior results    | `$N` positional resolution                |
| catalog         | `TOOLS` as API `tools` array       | same `TOOLS`, rendered to text            |
| undo            | one group per run                  | one group per pasted batch                |
| cost / key      | metered, needs API key             | free, no key                              |

Keeping both lets users with a key get a one-click agent and users without one
get the identical capability through their existing chatbot subscription.
