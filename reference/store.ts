// Reactive document store. Because the document is plain JSON, undo/redo is a
// trivial snapshot history. The UI and agent both mutate via dispatch().
import { CadDocument, emptyDocument, EvalResult } from "./types";
import { applyCommand, Command } from "./commands";
import { build } from "./kernel/client";

type Listener = () => void;

const STORAGE_KEY = "fusionforge.doc";

class Store {
  doc: CadDocument = load() ?? emptyDocument();
  lastResult: EvalResult | null = null;
  building = false;
  private history: CadDocument[] = [];
  private future: CadDocument[] = [];
  private listeners = new Set<Listener>();
  private evalSeq = 0;

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit() {
    for (const l of this.listeners) l();
  }

  // Single entry point. Returns { ok, error } so callers (and the agent) get
  // structured feedback. `group` keeps multi-step agent runs as one undo entry.
  dispatch(cmd: Command, opts: { group?: boolean } = {}): { ok: boolean; error?: string; createdId?: string } {
    const res = applyCommand(this.doc, cmd);
    if (!res.ok) {
      this.emit();
      return { ok: false, error: res.error };
    }
    if (!opts.group) {
      this.history.push(this.doc);
      if (this.history.length > 100) this.history.shift();
      this.future = [];
    }
    this.doc = res.doc;
    persist(this.doc);
    this.scheduleEval();
    this.emit();
    return { ok: true, createdId: res.createdId };
  }

  beginGroup(): CadDocument {
    const snapshot = JSON.parse(JSON.stringify(this.doc));
    this.history.push(snapshot);
    if (this.history.length > 100) this.history.shift();
    this.future = [];
    return snapshot;
  }

  replaceDoc(doc: CadDocument, recordHistory = true) {
    if (recordHistory) {
      this.history.push(this.doc);
      this.future = [];
    }
    this.doc = doc;
    persist(this.doc);
    this.scheduleEval();
    this.emit();
  }

  undo() {
    const prev = this.history.pop();
    if (!prev) return;
    this.future.push(this.doc);
    this.doc = prev;
    persist(this.doc);
    this.scheduleEval();
    this.emit();
  }
  redo() {
    const next = this.future.pop();
    if (!next) return;
    this.history.push(this.doc);
    this.doc = next;
    persist(this.doc);
    this.scheduleEval();
    this.emit();
  }

  private evalTimer: any = null;
  scheduleEval() {
    clearTimeout(this.evalTimer);
    this.evalTimer = setTimeout(() => this.runEval(), 60);
  }

  async runEval() {
    const seq = ++this.evalSeq;
    this.building = true;
    this.emit();
    try {
      const result = await build(this.doc);
      if (seq !== this.evalSeq) return; // a newer eval superseded this one
      this.lastResult = result;
    } catch (e: any) {
      this.lastResult = {
        bodies: [],
        summary: { units: this.doc.units, parameters: {}, timeline: [], bodies: [], lastError: String(e?.message || e) },
        errors: [String(e?.message || e)],
      };
    } finally {
      if (seq === this.evalSeq) {
        this.building = false;
        this.emit();
      }
    }
  }
}

function persist(doc: CadDocument) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(doc)); } catch {}
}
function load(): CadDocument | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as CadDocument) : null;
  } catch {
    return null;
  }
}

export const store = new Store();
