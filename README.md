# ClipBundle

**Drive an app with an LLM through copy/paste — no API key, no metered cost, no
automation of any third-party chat service.**

ClipBundle is a small, framework-agnostic TypeScript module that lets an AI
chat session operate your application's command bus. Instead of calling a model
provider's API, the *human* is the transport: they copy a generated prompt into
their normal free web chatbot (Claude.ai / ChatGPT / Gemini), paste the reply
back, and the app parses it, runs the requested commands, and auto-generates the
next message to paste. Repeat until the model says it's done.

It was extracted from **FusionForge** (a browser parametric CAD app), where it
is the "Better Clipboard" agent backend that runs side-by-side with a
conventional API backend over the *same* tool catalog.

---

## Why this exists

A normal in-app AI agent calls a model API directly. That requires:

- an **API key** the user has to obtain, paste, and trust your app with, and
- **metered spend** on every token.

Many users already pay for Claude.ai / ChatGPT Plus / Gemini and would rather
use *that* session. But a pasted web chat gives you none of the machinery that
makes tool-use work:

| Native tool-use gives you…            | A pasted web chat has…              |
| ------------------------------------- | ----------------------------------- |
| a structured list of tool calls       | free-form prose + maybe a code block |
| `tool_use_id` / `tool_result` plumbing | nothing — no ids, no callback channel |
| the ability to reference a just-made id | no way to name an id it can't see yet |

ClipBundle's **`ffcall/1`** protocol recreates exactly those three things in
plain text, so the *same* tool catalog and the *same* executor that power an API
agent also work over copy/paste — ToS-clean, key-free, and free of cost.

> **It does not script, automate, or call the chat services.** It only reads and
> writes the user's clipboard. The user pastes by hand through the official web
> app. That is the whole point and the line you must not cross.

---

## The loop in one picture

```
 ┌─ your app ──────────────────────────────────────────────┐
 │                                                          │
 │  request ──► buildInitialPrompt(host, req) ──► clipboard │
 │                                                          │
 └──────────────────────────────┬───────────────────────────┘
                                 │  user pastes into a FREE web chatbot
                                 ▼
                       ┌──────────────────┐
                       │  Claude / GPT /  │  emits ONE ```ffcall block
                       │  Gemini (web UI) │  of JSON Lines
                       └────────┬─────────┘
                                │  user copies the reply, pastes back
 ┌──────────────────────────────▼───────────────────────────┐
 │  applyPaste(host, reply):                                │
 │    parse ffcall ─► resolve "$N" ids ─► executeTool× ─►    │
 │    runEval ─► build continuation block ─► clipboard ──────┼─► user pastes back ↩
 │  (until header status:"done")                            │
 └──────────────────────────────────────────────────────────┘
```

One `applyPaste` = one batch of tool calls = **one undo entry**. Kernel/command
errors ride back into the continuation block, so the model self-corrects on the
next paste.

---

## What's in this bundle

```
clipbundle/
├── README.md                  ← you are here (the primer)
├── docs/
│   ├── PROTOCOL.md            ← the ffcall/1 wire format, in full
│   ├── ARCHITECTURE.md        ← how it works internally + the two-backend design
│   └── PORTING.md             ← step-by-step: add ClipBundle to a new app
├── src/                       ← the reusable, decoupled module (drop-in)
│   ├── host.ts                ← the ClipHost contract you implement (~1 object)
│   ├── clipboardAgent.ts      ← the ffcall/1 engine: prompt / parse / apply / copy
│   └── exampleHost.ts         ← a 40-line todo-app host showing the whole contract
└── reference/                 ← verbatim FusionForge source, as a worked example
    ├── clipboardMode.ts       ← the original (app-coupled) engine
    ├── tools.ts               ← tool catalog + executeTool over a command bus
    ├── agentLoop.ts           ← the sibling API backend (shares TOOLS + executeTool)
    ├── store.ts               ← the command bus (dispatch / beginGroup / runEval)
    └── ui-wiring.md           ← the HTML / CSS / event wiring for the panel
```

- Building something new? Use **`src/`** + **`docs/PORTING.md`**.
- Want to see it working in a real app first? Read **`reference/`**.

---

## 30-second integration

```ts
import { buildInitialPrompt, applyPaste, copyText } from "clipbundle/src/clipboardAgent";
import type { ClipHost } from "clipbundle/src/host";

const host: ClipHost = { /* tools(), executeTool(), system(), stateSummary() */ };

// ① user submits a request:
await copyText(buildInitialPrompt(host, userRequest));   // → clipboard, user pastes into chatbot

// ② user pastes the chatbot's reply back:
const rep = await applyPaste(host, pastedReply, logEvent);
if (rep.nextPrompt) await copyText(rep.nextPrompt);      // continuation → clipboard, repeat
// rep.status === "done" && !rep.hadError  → finished
```

The only app-specific work is implementing `ClipHost` (see
[`src/host.ts`](src/host.ts) and [`src/exampleHost.ts`](src/exampleHost.ts)).

---

## Design principles (why it's robust)

1. **One source of truth for tools.** The prompt catalog is *rendered from* the
   live `tools()` array, and the same `input_schema` objects double as the
   Anthropic API `tools` array. Add a tool once; both backends and the prompt
   get it.
2. **The model never sees an id it didn't make.** `"$N"` references the id
   minted by the Nth call *in the same batch*, resolved locally at apply time.
   This is the single trick that makes multi-step creation work without
   tool_result ids.
3. **Errors are data, not exceptions.** `applyPaste` never throws; every
   failure becomes a line in the continuation block, so the model fixes itself.
4. **One paste, one undo.** `beginGroup()` brackets each batch.
5. **Lenient parsing.** Smart-quote normalisation, `ffcall`-fence preference
   with generic-fence and whole-text fallbacks, and per-line skipping mean messy
   chatbot output still applies.

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the full rationale and
[`docs/PROTOCOL.md`](docs/PROTOCOL.md) for the exact wire format.
