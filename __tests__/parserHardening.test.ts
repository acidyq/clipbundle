import { describe, it, expect } from "vitest";
import { parseFFCall, copyText } from "../src/clipboardAgent";

describe("parseFFCall — pretty-printed / multi-line JSON (the old total-failure case)", () => {
  it("parses a pretty-printed call object spread over many lines", () => {
    const raw = [
      "```ffcall",
      '{"protocol":"ffcall/1","status":"continue"}',
      "{",
      '  "call": "add_todo",',
      '  "input": {',
      '    "title": "milk"',
      "  }",
      "}",
      "```",
    ].join("\n");
    const r = parseFFCall(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batch.calls).toEqual([{ call: "add_todo", input: { title: "milk" } }]);
  });

  it("parses a body that is a JSON array of objects", () => {
    const raw = [
      "```ffcall",
      "[",
      '  {"protocol":"ffcall/1","status":"done"},',
      '  {"call":"add_todo","input":{"title":"x"}}',
      "]",
      "```",
    ].join("\n");
    const r = parseFFCall(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batch.status).toBe("done");
    expect(r.batch.calls).toHaveLength(1);
  });

  it("tolerates a trailing comma", () => {
    const raw = '```ffcall\n{"protocol":"ffcall/1","status":"done"}\n{"call":"add_todo","input":{"title":"x"},}\n```';
    const r = parseFFCall(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batch.calls).toEqual([{ call: "add_todo", input: { title: "x" } }]);
  });

  it("still keeps good JSONL calls when a broken brace sits in prose (line view wins)", () => {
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
  });
});

describe("extractBody — content-scored fence selection", () => {
  it("prefers the real ffcall block over a trailing ```json example", () => {
    const raw = [
      "Here is what I'll do:",
      "```ffcall",
      '{"protocol":"ffcall/1","status":"done"}',
      '{"call":"add_todo","input":{"title":"real"}}',
      "```",
      "For reference, the shape is:",
      "```json",
      '{ "call": "add_todo", "input": { "title": "EXAMPLE" } }',
      "```",
    ].join("\n");
    const r = parseFFCall(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // the ```ffcall tag wins outright; the example must not leak in
    expect(r.batch.calls).toEqual([{ call: "add_todo", input: { title: "real" } }]);
  });

  it("recovers a truncated/unclosed ffcall fence", () => {
    const raw = [
      "```ffcall",
      '{"protocol":"ffcall/1","status":"continue"}',
      '{"call":"add_todo","input":{"title":"x"}}',
      // no closing fence — paste got cut off
    ].join("\n");
    const r = parseFFCall(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batch.calls).toHaveLength(1);
  });

  it("picks the ffcall-looking generic fence, not just the last fence", () => {
    const raw = [
      "```json",
      '{"protocol":"ffcall/1","status":"done"}',
      '{"call":"add_todo","input":{"title":"x"}}',
      "```",
      "```bash",
      "echo unrelated",
      "```",
    ].join("\n");
    const r = parseFFCall(raw);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batch.calls).toHaveLength(1);
  });
});

describe("copyText — Node-safe", () => {
  it("returns false instead of throwing when no clipboard exists", async () => {
    // jsdom is not configured for these tests, so navigator/document are absent.
    await expect(copyText("hello")).resolves.toBe(false);
  });
});
