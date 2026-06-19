// A fresh, isolated ClipHost per test so module-level state never leaks between
// cases (the shipped exampleHost.todoHost shares one `db`, which is fine for a
// demo but wrong for assertions).
import type { ClipHost, ToolDef, ToolOutcome } from "../src/host";

export interface Todo {
  id: string;
  title: string;
  done: boolean;
}

const TOOLS: ToolDef[] = [
  {
    name: "add_todo",
    description: "Add a todo item. Returns its id (reference it with $N in the same batch).",
    input_schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
  },
  {
    name: "set_done",
    description: "Mark a todo done or not done.",
    input_schema: {
      type: "object",
      properties: { id: { type: "string" }, done: { type: "boolean" } },
      required: ["id", "done"],
    },
  },
];

export function makeTestHost(): { host: ClipHost; todos: Todo[] } {
  const db: { todos: Todo[]; seq: number } = { todos: [], seq: 0 };
  const newId = () => `t${++db.seq}`;
  const host: ClipHost = {
    tools: () => TOOLS,
    async executeTool(name, input): Promise<ToolOutcome> {
      switch (name) {
        case "add_todo": {
          const id = newId();
          db.todos.push({ id, title: input.title, done: false });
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
    system: () => "You manage a todo list.",
    stateSummary: () => ({ todos: db.todos }),
  };
  return { host, todos: db.todos };
}
