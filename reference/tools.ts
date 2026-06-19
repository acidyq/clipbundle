// ---------------------------------------------------------------------------
// Agent tool surface. Each tool is a THIN wrapper over store.dispatch() — the
// exact same command bus the UI buttons use. That is what gives the agent
// "full access": anything a user can do, the agent can do, and vice versa.
// ---------------------------------------------------------------------------
import { store } from "../store";
import type { Command } from "../commands";

export interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, any>;
}

const num = { type: "number" } as const;
const numOrExpr = {
  oneOf: [{ type: "number" }, { type: "string", description: "parameter expression, e.g. 'width/2'" }],
} as const;
const point2 = { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 } as const;
const edgeSel = { type: "string", enum: ["all", "top", "bottom", "vertical", "horizontal"] } as const;

export const TOOLS: ToolDef[] = [
  {
    name: "get_state",
    description: "Return the current CAD document: units, resolved parameters, the feature timeline, and every body with its bounding box, size, and volume. Call this before editing to know body names and current dimensions.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "set_parameter",
    description: "Create or update a named design parameter (e.g. width=40). Parameters can be used in any dimension as an expression like 'width/2'. The whole model re-evaluates.",
    input_schema: { type: "object", properties: { name: { type: "string" }, value: numOrExpr }, required: ["name", "value"] },
  },
  {
    name: "create_sketch",
    description: "Create a new empty sketch on a base plane. Returns the sketch id. Then add profiles with add_rectangle/add_circle/add_polygon, then extrude or revolve.",
    input_schema: {
      type: "object",
      properties: { plane: { type: "string", enum: ["XY", "XZ", "YZ"] }, offset: numOrExpr, name: { type: "string" } },
      required: ["plane"],
    },
  },
  {
    name: "add_rectangle",
    description: "Add a centered rectangle profile to a sketch.",
    input_schema: { type: "object", properties: { sketch_id: { type: "string" }, center: point2, width: numOrExpr, height: numOrExpr }, required: ["sketch_id", "center", "width", "height"] },
  },
  {
    name: "add_circle",
    description: "Add a circle profile to a sketch (used for round bosses or, with an extrude cut, holes).",
    input_schema: { type: "object", properties: { sketch_id: { type: "string" }, center: point2, radius: numOrExpr }, required: ["sketch_id", "center", "radius"] },
  },
  {
    name: "add_polygon",
    description: "Add a regular polygon profile (sides>=3) to a sketch.",
    input_schema: { type: "object", properties: { sketch_id: { type: "string" }, center: point2, radius: numOrExpr, sides: { type: "integer", minimum: 3 } }, required: ["sketch_id", "center", "radius", "sides"] },
  },
  {
    name: "extrude",
    description: "Extrude a sketch into a 3D body. operation 'newBody' makes a new solid; 'join' fuses into the most recent body; 'cut' subtracts from the most recent body (use this for holes/pockets).",
    input_schema: {
      type: "object",
      properties: { sketch_id: { type: "string" }, distance: numOrExpr, operation: { type: "string", enum: ["newBody", "join", "cut"] }, name: { type: "string" } },
      required: ["sketch_id", "distance"],
    },
  },
  {
    name: "revolve",
    description: "Revolve a sketch around an axis (default Y) by an angle in degrees to make a turned body.",
    input_schema: { type: "object", properties: { sketch_id: { type: "string" }, angle: numOrExpr, axis: { type: "string", enum: ["X", "Y", "Z"] }, name: { type: "string" } }, required: ["sketch_id", "angle"] },
  },
  {
    name: "fillet",
    description: "Round edges of a body. Select which edges with edges: all|top|bottom|vertical|horizontal.",
    input_schema: { type: "object", properties: { body: { type: "string", description: "body name or id" }, edges: edgeSel, radius: numOrExpr }, required: ["body", "edges", "radius"] },
  },
  {
    name: "chamfer",
    description: "Bevel edges of a body. Select edges with edges: all|top|bottom|vertical|horizontal.",
    input_schema: { type: "object", properties: { body: { type: "string" }, edges: edgeSel, distance: numOrExpr }, required: ["body", "edges", "distance"] },
  },
  {
    name: "shell",
    description: "Hollow out a body to a wall thickness, leaving one face open (default top).",
    input_schema: { type: "object", properties: { body: { type: "string" }, thickness: numOrExpr, open_face: { type: "string", enum: ["top", "bottom"] } }, required: ["body", "thickness"] },
  },
  {
    name: "boolean",
    description: "Combine two bodies: union | subtract | intersect. target and tool are body names/ids.",
    input_schema: { type: "object", properties: { kind: { type: "string", enum: ["union", "subtract", "intersect"] }, target: { type: "string" }, tool: { type: "string" } }, required: ["kind", "target", "tool"] },
  },
  {
    name: "edit_feature",
    description: "Edit parameters of an existing timeline feature by id (e.g. change an extrude distance or fillet radius). Use get_state to find feature ids.",
    input_schema: { type: "object", properties: { feature_id: { type: "string" }, patch: { type: "object" } }, required: ["feature_id", "patch"] },
  },
  {
    name: "delete_feature",
    description: "Delete a feature from the timeline by id.",
    input_schema: { type: "object", properties: { feature_id: { type: "string" } }, required: ["feature_id"] },
  },
];

// Result of executing one tool. `text` is the human/LLM-readable line (same
// string both agent modes log and feed back); `ok`/`createdId` let the
// clipboard mode resolve "$N" id back-references. `store.dispatch` already
// returns `createdId` — this just stops `executeTool` from throwing it away.
export interface ToolOutcome {
  text: string;
  ok: boolean;
  createdId?: string;
}

// Execute a tool call against the command bus. Returns the outcome (text fed
// back to the LLM, plus ok/createdId for the clipboard-mode applier).
export async function executeTool(name: string, input: any): Promise<ToolOutcome> {
  const d = (cmd: Command) => store.dispatch(cmd, { group: true });
  // Build an outcome from a command result + the message for the happy path.
  const out = (r: { ok: boolean; error?: string; createdId?: string }, okText: string): ToolOutcome =>
    ({ text: r.ok ? okText : `ERROR: ${r.error}`, ok: r.ok, createdId: r.createdId });

  switch (name) {
    case "get_state": {
      // Make sure geometry reflects the latest edits before reporting.
      await store.runEval();
      return { text: JSON.stringify(store.lastResult?.summary ?? { note: "empty" }), ok: true };
    }
    case "set_parameter": {
      const r = d({ op: "setParameter", name: input.name, value: input.value });
      return out(r, `Parameter ${input.name} = ${input.value}.`);
    }
    case "create_sketch": {
      const r = d({ op: "createSketch", plane: input.plane, offset: input.offset, name: input.name });
      return out(r, `Created sketch ${r.createdId} on ${input.plane}.`);
    }
    case "add_rectangle": {
      const r = d({ op: "addRectangle", sketchId: input.sketch_id, center: input.center, width: input.width, height: input.height });
      return out(r, `Added rectangle to ${input.sketch_id}.`);
    }
    case "add_circle": {
      const r = d({ op: "addCircle", sketchId: input.sketch_id, center: input.center, radius: input.radius });
      return out(r, `Added circle to ${input.sketch_id}.`);
    }
    case "add_polygon": {
      const r = d({ op: "addPolygon", sketchId: input.sketch_id, center: input.center, radius: input.radius, sides: input.sides });
      return out(r, `Added ${input.sides}-gon to ${input.sketch_id}.`);
    }
    case "extrude": {
      const r = d({ op: "extrude", sketchId: input.sketch_id, distance: input.distance, operation: input.operation, name: input.name });
      return out(r, `Extruded ${input.sketch_id} -> body ${r.createdId} (${input.operation || "newBody"}).`);
    }
    case "revolve": {
      const r = d({ op: "revolve", sketchId: input.sketch_id, angle: input.angle, axis: input.axis, name: input.name });
      return out(r, `Revolved ${input.sketch_id} -> body ${r.createdId}.`);
    }
    case "fillet": {
      const r = d({ op: "fillet", bodyId: input.body, edges: input.edges, radius: input.radius });
      return out(r, `Filleted ${input.edges} edges of ${input.body} r=${input.radius}.`);
    }
    case "chamfer": {
      const r = d({ op: "chamfer", bodyId: input.body, edges: input.edges, distance: input.distance });
      return out(r, `Chamfered ${input.edges} edges of ${input.body}.`);
    }
    case "shell": {
      const r = d({ op: "shell", bodyId: input.body, thickness: input.thickness, openFace: input.open_face });
      return out(r, `Shelled ${input.body} t=${input.thickness}.`);
    }
    case "boolean": {
      const r = d({ op: "boolean", kind: input.kind, targetId: input.target, toolId: input.tool });
      return out(r, `Boolean ${input.kind}: ${input.target} ◦ ${input.tool} -> ${r.createdId}.`);
    }
    case "edit_feature": {
      const r = d({ op: "editFeature", featureId: input.feature_id, patch: input.patch });
      return out(r, `Edited ${input.feature_id}.`);
    }
    case "delete_feature": {
      const r = d({ op: "deleteFeature", featureId: input.feature_id });
      return out(r, `Deleted ${input.feature_id}.`);
    }
    default:
      return { text: `ERROR: unknown tool ${name}`, ok: false };
  }
}
