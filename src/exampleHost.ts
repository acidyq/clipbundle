// ---------------------------------------------------------------------------
// Example ClipHost for a toy "todo list" app, to show the whole contract in
// one screen. Swap `db` for your real command bus and you are done.
//
// The point: ClipBundle never sees your domain types. You expose a tool catalog
// and an executeTool() that mutates your state; the engine handles prompt,
// parse, $N id-resolution, continuation, and clipboard.
// ---------------------------------------------------------------------------
import type { ClipHost, ToolDef, ToolOutcome } from "./host";

// --- a stand-in for your real app state / command bus ---
interface Todo { id: string; title: string; done: boolean }
const db: { todos: Todo[]; seq: number } = { todos: [], seq: 0 };
const newId = () => `t${++db.seq}`;

const TOOLS: ToolDef[] = [
  {
    name: "add_todo",
    description: "Add a todo item. Returns its id so you can reference it with $N to mark it done in the same batch.",
    input_schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
  },
  {
    name: "set_done",
    description: "Mark a todo done or not done. `id` accepts a literal id or a $N reference to an add_todo earlier in this batch.",
    input_schema: {
      type: "object",
      properties: { id: { type: "string" }, done: { type: "boolean" } },
      required: ["id", "done"],
    },
  },
];

export const todoHost: ClipHost = {
  tools: () => TOOLS,

  async executeTool(name, input): Promise<ToolOutcome> {
    switch (name) {
      case "add_todo": {
        const id = newId();
        db.todos.push({ id, title: input.title, done: false });
        // Return createdId so a later set_done {"id":"$N"} in the same batch
        // resolves. The engine appends a "[id=t1]" tag to the result line, so the
        // host text need not repeat the id.
        return { ok: true, text: `Added "${input.title}".`, createdId: id };
      }
      case "set_done": {
        const t = db.todos.find((x) => x.id === input.id);
        if (!t) return { ok: false, text: `ERROR: no todo ${input.id}` };
        t.done = !!input.done;
        return { ok: true, text: `${t.id} done=${t.done}.` };
      }
      default:
        return { ok: false, text: `ERROR: unknown tool ${name}` };
    }
  },

  system: () =>
    "You manage a todo list. Use the tools to add and complete items. " +
    "Confirm briefly when the request is satisfied.",

  // Small, JSON-serialisable; sent every turn so the model sees current items.
  stateSummary: () => ({ todos: db.todos }),

  // No undo/eval in this toy app — both are optional on ClipHost.
};

// Wiring (pseudo): identical to ui-wiring.md, passing todoHost as the first arg:
//
//   import { buildInitialPrompt, applyPaste, copyText } from "./clipboardAgent";
//   copyText(buildInitialPrompt(todoHost, userRequest));
//   const rep = await applyPaste(todoHost, pastedReply, logEvent);
//   if (rep.nextPrompt) copyText(rep.nextPrompt);
