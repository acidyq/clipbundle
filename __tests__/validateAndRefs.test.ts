import { describe, it, expect } from "vitest";
import { validateCall, resolveRefs } from "../src/clipboardAgent";
import { makeTestHost } from "./testHost";

describe("validateCall — catalog pre-flight", () => {
  it("accepts a well-formed call", () => {
    const { host } = makeTestHost();
    const v = validateCall(host, "add_todo", { title: "milk" });
    expect(v.error).toBeNull();
    expect(v.warnings).toHaveLength(0);
  });

  it("flags an unknown tool with a did-you-mean hint", () => {
    const { host } = makeTestHost();
    const v = validateCall(host, "add_todoo", { title: "x" });
    expect(v.error).toMatch(/unknown tool "add_todoo"/);
    expect(v.error).toMatch(/Did you mean: add_todo/);
  });

  it("lists valid tools when nothing is close", () => {
    const { host } = makeTestHost();
    const v = validateCall(host, "frobnicate", {});
    expect(v.error).toMatch(/Valid tools: add_todo, set_done/);
  });

  it("hard-fails on a missing required arg", () => {
    const { host } = makeTestHost();
    const v = validateCall(host, "add_todo", {});
    expect(v.error).toMatch(/missing required arg\(s\): title/);
  });

  it("warns (non-fatal) on an unknown extra arg", () => {
    const { host } = makeTestHost();
    const v = validateCall(host, "add_todo", { title: "x", titel: "typo" });
    expect(v.error).toBeNull();
    expect(v.warnings[0]).toMatch(/unknown arg\(s\): titel/);
  });
});

describe("resolveRefs — $N backward references", () => {
  it("resolves a valid backward reference", () => {
    const warns: string[] = [];
    const out = resolveRefs({ id: "$1", done: true }, ["t1"], 1, warns);
    expect(out).toEqual({ id: "t1", done: true });
    expect(warns).toHaveLength(0);
  });

  it("leaves a forward/self reference literal and warns", () => {
    const warns: string[] = [];
    // call index 0 -> available=0, so $1 points at itself/forward
    const out = resolveRefs({ id: "$1" }, [], 0, warns);
    expect(out).toEqual({ id: "$1" });
    expect(warns[0]).toMatch(/only #1\.\.#0 precede/);
  });

  it("leaves an out-of-range reference literal and warns", () => {
    const warns: string[] = [];
    const out = resolveRefs({ id: "$5" }, ["t1"], 1, warns);
    expect(out).toEqual({ id: "$5" });
    expect(warns[0]).toMatch(/references call #5/);
  });

  it("leaves an empty-id reference literal and warns (no silent vanish)", () => {
    const warns: string[] = [];
    // a prior call that returned no createdId leaves "" in the slot
    const out = resolveRefs({ id: "$1" }, [""], 1, warns);
    expect(out).toEqual({ id: "$1" });
    expect(warns[0]).toMatch(/resolved empty/);
  });

  it("recurses into arrays and nested objects", () => {
    const warns: string[] = [];
    const out = resolveRefs({ ids: ["$1", "$2"], meta: { ref: "$1" } }, ["a", "b"], 2, warns);
    expect(out).toEqual({ ids: ["a", "b"], meta: { ref: "a" } });
    expect(warns).toHaveLength(0);
  });
});
