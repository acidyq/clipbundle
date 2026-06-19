import { describe, it, expect } from "vitest";
import { applyPaste } from "../src/clipboardAgent";
import type { AgentEvent } from "../src/host";
import { makeTestHost } from "./testHost";

const fence = (...lines: string[]) => ["```ffcall", ...lines, "```"].join("\n");

describe("applyPaste — end-to-end round trip", () => {
  it("executes a chained $N batch in one paste, echoes [id=...]", async () => {
    const { host, todos } = makeTestHost();
    const events: AgentEvent[] = [];
    const raw = fence(
      '{"protocol":"ffcall/1","status":"done","note":"add milk and finish it"}',
      '{"call":"add_todo","input":{"title":"milk"}}',
      '{"call":"set_done","input":{"id":"$1","done":true}}',
    );
    const rep = await applyPaste(host, raw, (e) => events.push(e));

    expect(rep.hadError).toBe(false);
    expect(rep.status).toBe("done");
    expect(rep.nextPrompt).toBeUndefined(); // clean done => loop ends
    expect(todos).toEqual([{ id: "t1", title: "milk", done: true }]);
    // the minted id is echoed in a greppable tag
    expect(rep.lines[0]).toMatch(/\[id=t1\]/);
    // the model's plan summary is surfaced as a thinking event
    expect(events.some((e) => e.type === "thinking" && e.text === "add milk and finish it")).toBe(true);
  });

  it("turns an unknown tool into a self-correcting ERROR line and keeps looping", async () => {
    const { host } = makeTestHost();
    const raw = fence(
      '{"protocol":"ffcall/1","status":"done"}',
      '{"call":"add_todoo","input":{"title":"x"}}',
    );
    const rep = await applyPaste(host, raw, () => {});
    expect(rep.hadError).toBe(true);
    expect(rep.lines.some((l) => /ERROR: unknown tool "add_todoo"/.test(l))).toBe(true);
    // hadError forces a continuation even though the model said "done"
    expect(rep.nextPrompt).toBeDefined();
  });

  it("skips a missing-required call but still runs the rest of the batch", async () => {
    const { host, todos } = makeTestHost();
    const raw = fence(
      '{"protocol":"ffcall/1","status":"continue"}',
      '{"call":"add_todo","input":{}}',
      '{"call":"add_todo","input":{"title":"good"}}',
    );
    const rep = await applyPaste(host, raw, () => {});
    expect(rep.hadError).toBe(true);
    expect(rep.lines.some((l) => /missing required arg\(s\): title/.test(l))).toBe(true);
    // the well-formed call still executed
    expect(todos.map((t) => t.title)).toEqual(["good"]);
  });

  it("never throws — a parse failure becomes a pasteable continuation", async () => {
    const { host } = makeTestHost();
    const rep = await applyPaste(host, "no block here", () => {});
    expect(rep.hadError).toBe(true);
    expect(rep.nextPrompt).toContain("PARSE ERROR");
  });

  it("warns but still executes when a $N points at a no-id call", async () => {
    const { host, todos } = makeTestHost();
    const raw = fence(
      '{"protocol":"ffcall/1","status":"continue"}',
      '{"call":"add_todo","input":{"title":"a"}}',
      '{"call":"set_done","input":{"id":"$1","done":true}}',
      // $2 points at set_done, which mints no id -> warn, leave literal, host errors clearly
      '{"call":"set_done","input":{"id":"$2","done":true}}',
    );
    const rep = await applyPaste(host, raw, () => {});
    expect(rep.lines.some((l) => /WARN:.*resolved empty/.test(l))).toBe(true);
    expect(todos[0].done).toBe(true);
  });
});
