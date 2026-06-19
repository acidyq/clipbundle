import { describe, it, expect } from "vitest";
import { parseFFCall } from "../src/clipboardAgent";

// The parser's whole job is tolerating messy real chatbot output. Pin the
// tolerances that matter — and the boundaries where it must give up cleanly.
describe("parseFFCall — leniency corpus", () => {
  it("parses a clean ffcall fence", () => {
    const raw = [
      "```ffcall",
      '{"protocol":"ffcall/1","status":"continue","note":"add milk"}',
      '{"call":"add_todo","input":{"title":"milk"}}',
      "```",
    ].join("\n");
    const r = parseFFCall(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batch.status).toBe("continue");
    expect(r.batch.note).toBe("add milk");
    expect(r.batch.calls).toEqual([{ call: "add_todo", input: { title: "milk" } }]);
  });

  it("normalises smart quotes", () => {
    const raw =
      "```ffcall\n{“protocol”:“ffcall/1”,“status”:“done”}\n```";
    const r = parseFFCall(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batch.status).toBe("done");
  });

  it("accepts a re-tagged ```json fence", () => {
    const raw = '```json\n{"protocol":"ffcall/1","status":"continue"}\n{"call":"add_todo","input":{"title":"x"}}\n```';
    const r = parseFFCall(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batch.calls).toHaveLength(1);
  });

  it("survives prose wrapped around the block", () => {
    const raw = [
      "Sure! Here you go:",
      "```ffcall",
      '{"protocol":"ffcall/1","status":"done"}',
      "```",
      "Hope that helps!",
    ].join("\n");
    const r = parseFFCall(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batch.status).toBe("done");
  });

  it("falls back to a fenceless body", () => {
    const raw = '{"protocol":"ffcall/1","status":"continue"}\n{"call":"add_todo","input":{"title":"x"}}';
    const r = parseFFCall(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batch.calls).toHaveLength(1);
  });

  it("skips unparseable lines as non-fatal warnings, keeps good calls", () => {
    const raw = [
      "```ffcall",
      '{"protocol":"ffcall/1","status":"continue"}',
      "this line is broken {{{",
      '{"call":"add_todo","input":{"title":"ok"}}',
      "```",
    ].join("\n");
    const r = parseFFCall(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batch.calls).toEqual([{ call: "add_todo", input: { title: "ok" } }]);
    expect(r.batch.warnings.length).toBe(1);
  });

  it("ignores // comment lines", () => {
    const raw = [
      "```ffcall",
      "// here is the plan",
      '{"protocol":"ffcall/1","status":"done"}',
      "```",
    ].join("\n");
    const r = parseFFCall(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batch.warnings).toHaveLength(0);
  });

  it("defaults a missing header to continue", () => {
    const raw = '```ffcall\n{"call":"add_todo","input":{"title":"x"}}\n```';
    const r = parseFFCall(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batch.status).toBe("continue");
  });

  it("hard-fails on a mismatched protocol version", () => {
    const raw = '```ffcall\n{"protocol":"ffcall/2","status":"done"}\n```';
    const r = parseFFCall(raw);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/ffcall\/1 required/);
  });

  it("hard-fails when there is no block at all", () => {
    const r = parseFFCall("I cannot help with that.");
    expect(r.ok).toBe(false);
  });
});
