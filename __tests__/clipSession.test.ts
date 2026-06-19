import { describe, it, expect } from "vitest";
import { createClipSession } from "../src/clipboardAgent";
import { makeTestHost } from "./testHost";

const fence = (...lines: string[]) => ["```ffcall", ...lines, "```"].join("\n");

describe("ClipSession", () => {
  it("emits the initial prompt and records the transcript", () => {
    const { host } = makeTestHost();
    const s = createClipSession(host);
    const prompt = s.start("add milk");
    expect(prompt).toContain("## User request");
    expect(prompt).toContain("add milk");
    expect(s.turn).toBe(0);
    expect(s.transcript).toEqual([{ role: "user", text: "add milk" }]);
  });

  it("counts turns and flags a clean done", async () => {
    const { host, todos } = makeTestHost();
    const s = createClipSession(host);
    s.start("add milk and finish it");
    const rep = await s.apply(
      fence(
        '{"protocol":"ffcall/1","status":"done"}',
        '{"call":"add_todo","input":{"title":"milk"}}',
        '{"call":"set_done","input":{"id":"$1","done":true}}',
      ),
    );
    expect(rep.turn).toBe(1);
    expect(rep.done).toBe(true);
    expect(rep.modelClaimedDone).toBe(false);
    expect(rep.nextPrompt).toBeUndefined();
    expect(todos[0].done).toBe(true);
  });

  it("distinguishes a model that claims done while a call errored", async () => {
    const { host } = makeTestHost();
    const s = createClipSession(host);
    s.start("do a thing");
    const rep = await s.apply(
      fence('{"protocol":"ffcall/1","status":"done"}', '{"call":"nope","input":{}}'),
    );
    expect(rep.done).toBe(false);
    expect(rep.modelClaimedDone).toBe(true);
    expect(rep.nextPrompt).toBeDefined();
  });

  it("ignores a duplicate paste instead of double-creating state", async () => {
    const { host, todos } = makeTestHost();
    const s = createClipSession(host);
    s.start("add milk");
    const batch = fence(
      '{"protocol":"ffcall/1","status":"continue"}',
      '{"call":"add_todo","input":{"title":"milk"}}',
    );
    const first = await s.apply(batch);
    expect(first.duplicate).toBe(false);
    expect(todos).toHaveLength(1);

    const warns: string[] = [];
    const second = await s.apply(batch, (e) => {
      if (e.type === "error" && e.text) warns.push(e.text);
    });
    expect(second.duplicate).toBe(true);
    expect(second.turn).toBe(first.turn); // no turn consumed
    expect(todos).toHaveLength(1); // NOT double-created
    expect(warns.some((w) => /Duplicate paste ignored/.test(w))).toBe(true);
  });

  it("re-runs a duplicate when forced", async () => {
    const { host, todos } = makeTestHost();
    const s = createClipSession(host);
    s.start("add milk");
    const batch = fence(
      '{"protocol":"ffcall/1","status":"continue"}',
      '{"call":"add_todo","input":{"title":"milk"}}',
    );
    await s.apply(batch);
    const forced = await s.apply(batch, () => {}, { force: true });
    expect(forced.duplicate).toBe(false);
    expect(todos).toHaveLength(2); // intentional re-run
  });

  it("does not treat a genuinely new batch as a duplicate", async () => {
    const { host, todos } = makeTestHost();
    const s = createClipSession(host);
    s.start("add two");
    await s.apply(fence('{"protocol":"ffcall/1","status":"continue"}', '{"call":"add_todo","input":{"title":"a"}}'));
    const next = await s.apply(fence('{"protocol":"ffcall/1","status":"done"}', '{"call":"add_todo","input":{"title":"b"}}'));
    expect(next.duplicate).toBe(false);
    expect(todos.map((t) => t.title)).toEqual(["a", "b"]);
  });

  it("enforces a runaway guard at maxTurns", async () => {
    const { host } = makeTestHost();
    const s = createClipSession(host, { maxTurns: 2 });
    s.start("loop forever");
    // distinct batches each turn so the duplicate-guard doesn't intercept them
    const cont = (n: number) =>
      fence('{"protocol":"ffcall/1","status":"continue"}', `{"call":"add_todo","input":{"title":"x${n}"}}`);
    await s.apply(cont(1)); // turn 1
    await s.apply(cont(2)); // turn 2
    const rep = await s.apply(cont(3)); // turn 3 -> blocked
    expect(rep.turn).toBe(3);
    expect(rep.hadError).toBe(true);
    expect(rep.lines[0]).toMatch(/maxTurns=2/);
  });
});
