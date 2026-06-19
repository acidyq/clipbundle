# The `ffcall/1` protocol

`ffcall/1` is the plain-text wire format ClipBundle uses in place of a model
provider's native tool-use channel. It is designed to be *easy for a chatbot to
emit correctly* and *forgiving to parse* when it doesn't.

There are two message directions:

- **App → model** (the prompt the user copies): human-readable Markdown.
- **Model → app** (the reply the user pastes back): exactly one fenced
  `ffcall` block of **JSON Lines**.

---

## 1. App → model

Two prompt shapes are generated, both plain Markdown:

### Initial prompt — `buildInitialPrompt(host, userRequest)`

```
<system preamble from host.system()>

## Response protocol (MANDATORY)
<the ffcall rules, verbatim — see §2>

## Tools
- add_todo(title)
    Add a todo item. Returns its id so you can reference it with $N ...
- set_done(id, done)
    Mark a todo done or not done. ...

## Current state
{"todos":[]}

## User request
add milk and bread, then mark milk done
```

### Continuation prompt — `buildContinuationPrompt(host, resultLines)`

The offline analogue of an API `tool_result` turn:

```
## Result of your last batch
- #1 add_todo: Added "milk". [id=t1]
- #2 add_todo: Added "bread". [id=t2]
- #3 set_done: t1 done=true.

## Updated state
{"todos":[{"id":"t1","title":"milk","done":true},{"id":"t2","title":"bread","done":false}]}

Continue with the next `ffcall` block. If the request is now fully satisfied,
reply with a header line whose "status" is "done" (and no further calls).
```

The **tool catalog** is rendered from `host.tools()`: each tool becomes
`- name(arg, optionalArg?)` followed by its description. Required args are bare;
optional args get a trailing `?`. The full `input_schema` is *not* dumped — the
signature line plus description is enough for the model and keeps the prompt
small.

The **state block** is `JSON.stringify(host.stateSummary())`, sent every turn so
the model always sees current ids, names, and any `lastError`.

---

## 2. Model → app

The model must reply with **exactly one** fenced code block tagged `ffcall`,
containing **JSON Lines** — one JSON object per line, no prose inside the block.

```
```ffcall
{"protocol":"ffcall/1","status":"continue","note":"add two items, complete milk"}
{"call":"add_todo","input":{"title":"milk"}}
{"call":"add_todo","input":{"title":"bread"}}
{"call":"set_done","input":{"id":"$1","done":true}}
```
```

### The header line (first object)

```jsonc
{"protocol":"ffcall/1","status":"continue","note":"<short summary>"}
```

| field      | required | meaning                                                           |
| ---------- | -------- | ----------------------------------------------------------------- |
| `protocol` | yes      | must be `"ffcall/1"`; a different value is a hard parse error      |
| `status`   | yes      | `"continue"` → more turns expected · `"done"` → request satisfied  |
| `note`     | no       | short human summary for the log                                   |

### Call lines (remaining objects)

```jsonc
{"call":"<tool_name>","input":{ ... }}
```

- `call` must match a tool name from the catalog.
- `input` is the argument object; omitted ⇒ `{}`.

### `$N` id references — the key mechanism

A value of the form `"$N"` (1-based) is replaced, at apply time, with the
`createdId` returned by the **Nth call line in the same block**. This lets the
model chain calls where a later call needs an id an earlier call just minted —
something it otherwise cannot do, because it never sees those ids.

```jsonc
{"call":"add_todo","input":{"title":"milk"}}          // call #1 → mints t1
{"call":"set_done","input":{"id":"$1","done":true}}   // "$1" → "t1" at apply time
```

Resolution is recursive (works inside nested objects and arrays).

**References point backward only.** A call may reference `"$1".."$K"` where `K`
is its own position minus one. A `"$N"` that is a self/forward reference
(`N ≥` the call's own position) or whose referenced call minted **no** id is
**left literal** and a precise `WARN:` line is added to the result log
(`$2 resolved empty — call #2 returned no id — left literal.`). This is the one
place a silent failure used to hide: an empty id slot now warns instead of
resolving to `""`.

**Cross-batch references.** `"$N"` only spans a single block. To use an object
created in a *previous* batch, copy its literal id from the `[id=...]` tag that
every minting call now appends to its result line (see the continuation example
in §1: `[id=t1]` → pass `"t1"`).

---

## 3. Parser tolerance

Real chatbot output is messy. `parseFFCall` deliberately tolerates it:

- **Smart quotes** `“ ” ‘ ’` are normalised to ASCII before parsing.
- **Fence recovery (5 levels):** prefer a closed ```` ```ffcall ```` fence; else an
  **unclosed** ```` ```ffcall ```` fence (a truncated paste — take everything after
  it); else, among generic ```` ``` ```` fences, the last one whose content
  *looks* like an ffcall block (contains `"protocol"`/`"call"`), so a trailing
  ```` ```json ```` *example* block doesn't win on position; else the last generic
  fence; else the whole paste.
- **Pretty-printed & array bodies:** the body is parsed two ways — as physical
  JSON Lines **and** by brace-matching that recovers objects spread over many
  lines or wrapped in a `[ … ]` array — and whichever recovers **more** real
  content wins (ties go to the line view). This means a model that pretty-prints
  its JSON, or emits a JSON array, still applies instead of failing with "No
  ffcall block found."
- **Trailing commas** (`{"a":1,}`, `[1,]`) are stripped on a retry before a chunk
  is declared unparseable.
- **Per-chunk resilience:** an object that fails `JSON.parse` (even after the
  comma retry), or parses but lacks a `call`, is **skipped with a warning**
  rather than aborting the batch.
- **Comment lines** beginning `//` are ignored.
- **Hard errors** (return `{ ok:false }`) only for: a wrong `protocol` value, or
  a body with no header *and* no call lines ("No ffcall block found").

Warnings are non-fatal and are surfaced into the result log and the
continuation block, so the model can see what it got wrong and resend.

---

## 3a. `ClipSession` — optional stateful wrapper

The exported functions are stateless by design. `createClipSession(host, { maxTurns? })`
wraps them with the bookkeeping most integrators want:

```ts
const session = createClipSession(host); // maxTurns defaults to 24
const prompt = session.start(userRequest);          // initial prompt
const rep = await session.apply(pastedReply, onEvent);
// rep.turn               — 1-based turn counter
// rep.done               — status "done" AND no error → genuinely finished
// rep.modelClaimedDone   — status "done" but a call errored → keep going to let it fix
// rep.duplicate          — same batch as last paste; ignored (re-offers prior result)
// session.transcript     — replayable [{role:"user"|"model", text}] log
```

It adds three things the bare functions can't, being stateless:

- a **runaway guard** (the raw loop has none; the native-API sibling caps at 24
  turns),
- a clearer terminal signal than `nextPrompt === undefined` (`done` vs
  `modelClaimedDone`), and
- a **double-apply guard**: pasting the *same* model reply twice (a stray
  re-click, or round-tripping the continuation by mistake) would otherwise re-run
  every create and silently duplicate state. The second apply is compared by a
  canonical signature (status + ordered calls, ignoring whitespace/fence/`note`),
  flagged `duplicate: true`, and **not executed** — the prior report is re-offered.
  Pass `session.apply(reply, onEvent, { force: true })` to run it anyway.

Advanced users can keep calling `buildInitialPrompt` / `applyPaste` directly.

---

## 4. Apply semantics

For one pasted batch (`applyPaste`):

1. `host.beginGroup?.()` — open one undo group for the whole batch.
2. For each call in order:
   - **Pre-flight validation against the live catalog** (`validateCall`). An
     unknown tool (with a Levenshtein *"Did you mean: …?"* hint) or a missing
     **required** arg is a hard per-call `ERROR:` line — the call is skipped, the
     rest of the batch still runs. An *unknown extra* arg is a non-fatal `WARN:`
     and the call still executes (a host whose schema sets
     `additionalProperties: true` suppresses even that). This is the validation
     the native-API backend gets for free.
   - Resolve `$N` refs (backward-only, see §2) → `host.executeTool(call, input)`
     → record `createdId` for later `$N` → append a `#i call: text [id=…]` result
     line → emit `tool` events for the UI.
3. `host.runEval?.()` — re-evaluate / re-render once.
4. If `hadError` **or** `status === "continue"`, build a continuation prompt
   (results + fresh state) as `nextPrompt`. If `status === "done"` and no error,
   `nextPrompt` is undefined → the loop is finished. (A model that claims
   `"done"` while a call errored still gets a continuation, so it can fix it.)

`applyPaste` never throws; a thrown executor becomes `ERROR: <message>`, a
failed line, and a continuation the user can paste straight back. The batch
header's `note` is surfaced as a `thinking` event so the human sees the model's
plan.

> **Batch sizing for the clipboard transport.** Unlike the API backend, every
> batch boundary here is a *manual* copy/paste round-trip. The prompt therefore
> tells the model to prefer **one self-contained, `$N`-chained block** over many
> tiny batches, splitting only when it genuinely must see a result first.

---

## 5. Versioning

The literal `ffcall/1` is exported as `FFCALL_VERSION`. Bump it only for a
breaking wire change; the header check rejects mismatched protocols so a stale
pasted block fails loudly instead of misapplying.
