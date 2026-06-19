# Reference UI wiring (verbatim from FusionForge)

These are the exact DOM, CSS, and event-wiring fragments that drive the
clipboard backend in the host app. They are plain DOM + a CSS-variable theme;
nothing here is framework-specific. Copy and adapt.

## HTML — the AI Agent panel (`index.html`)

```html
<section class="panel grow">
  <h2>AI Agent</h2>

  <!-- Tabs: switch between the API backend and the free clipboard backend -->
  <div id="agentModeTabs">
    <button id="modeApi"  class="tab active" type="button">API key</button>
    <button id="modeClip" class="tab"        type="button">Clipboard (free)</button>
  </div>

  <div id="agentLog"></div>

  <!-- The request box is shared by both modes. In clipboard mode the submit
       button copies a prompt instead of calling the API. -->
  <form id="agentForm">
    <textarea id="agentInput" rows="3"
      placeholder="e.g. Make a 60x40x12mm bracket with a 6mm hole in each corner"></textarea>
    <button id="agentSend" class="btn primary" type="submit">Run agent ▸</button>
  </form>

  <!-- Clipboard-only controls, hidden in API mode -->
  <div id="clipPanel" hidden>
    <button id="clipCopyPrompt" class="btn primary" type="button">① Copy prompt for chatbot ⧉</button>
    <textarea id="clipPasteIn" rows="4"
      placeholder="② Paste your chatbot's whole reply here"></textarea>
    <div class="clip-row">
      <button id="clipApply" class="btn primary" type="button">③ Apply ▸</button>
      <button id="clipReset" class="btn ghost"   type="button">New session</button>
    </div>
    <div class="muted clip-hint">
      Uses your normal Claude.ai / ChatGPT / Gemini session — no API key, no metered cost.
      Paste manually through the official web app; don't script or automate it.
      This app only touches your clipboard and never contacts those services.
    </div>
  </div>
</section>
```

## CSS (`style.css`)

```css
/* Agent mode toggle + clipboard panel */
#agentModeTabs { flex: 0 0 auto; display: flex; gap: 4px; margin-bottom: 8px; }
.tab       { flex: 1; background: var(--panel2); border: 1px solid var(--line); color: var(--muted);
             border-radius: 6px; padding: 5px 8px; font: inherit; font-size: 12px; cursor: pointer; }
.tab:hover { border-color: #45506080; }
.tab.active{ background: var(--accent); border-color: var(--accent); color: #fff; }
#clipPanel { flex: 0 0 auto; margin-top: 8px; display: flex; flex-direction: column; gap: 6px; }
#clipPasteIn { width: 100%; background: var(--panel2); border: 1px solid var(--line); color: var(--text);
               border-radius: 6px; padding: 7px; resize: vertical;
               font-family: ui-monospace, monospace; font-size: 12px; }
.clip-row { display: flex; gap: 6px; }
.clip-row .btn { flex: 1; }
.clip-hint { font-size: 11px; line-height: 1.4; }
```

## Event wiring (`main.ts`)

```ts
import { runAgent, AgentEvent } from "./agent/agentLoop";              // API backend
import { buildInitialPrompt, applyPaste, copyText } from "./agent/clipboardMode"; // clipboard backend

// One renderer for both backends; they emit the same AgentEvent stream.
function logEvent(e: AgentEvent) { /* append a line to #agentLog */ }

// Submit handler — in clipboard mode it copies the prompt instead of calling the API.
$("agentForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const prompt = ($("agentInput") as HTMLTextAreaElement).value.trim();
  if (!prompt) return;

  if (agentMode === "clipboard") {
    echoUser(prompt);
    const ok = await copyText(buildInitialPrompt(prompt));
    logEvent({ type: "text", text: ok
      ? "📋 Prompt copied. Paste it into your web chatbot, then paste the reply below and click Apply."
      : "Could not access the clipboard — select the prompt manually." });
    return;
  }
  await runAgent(prompt, logEvent);   // API mode
});

// Mode toggle (persisted in localStorage)
let agentMode: "api" | "clipboard" =
  localStorage.getItem("fusionforge.agentmode") === "clipboard" ? "clipboard" : "api";
function applyAgentMode() {
  const clip = agentMode === "clipboard";
  ($("clipPanel") as HTMLElement).hidden = !clip;
  ($("agentSend") as HTMLButtonElement).textContent = clip ? "Copy prompt ⧉" : "Run agent ▸";
  $("modeApi").classList.toggle("active", !clip);
  $("modeClip").classList.toggle("active", clip);
  localStorage.setItem("fusionforge.agentmode", agentMode);
}
$("modeApi").addEventListener("click",  () => { agentMode = "api";       applyAgentMode(); });
$("modeClip").addEventListener("click", () => { agentMode = "clipboard"; applyAgentMode(); });
applyAgentMode();

// ① Copy prompt — just re-submits the shared form.
$("clipCopyPrompt").addEventListener("click", () =>
  $("agentForm").dispatchEvent(new Event("submit", { cancelable: true })));

// ③ Apply — parse + execute the pasted reply, then auto-copy the continuation.
$("clipApply").addEventListener("click", async () => {
  const ta = $("clipPasteIn") as HTMLTextAreaElement;
  const raw = ta.value.trim();
  if (!raw) return;
  const rep = await applyPaste(raw, logEvent);
  if (rep.status === "done" && !rep.hadError) {
    logEvent({ type: "done" });
  } else if (rep.nextPrompt) {
    const ok = await copyText(rep.nextPrompt);
    logEvent({ type: "text", text: rep.hadError
      ? "Errors above — continuation copied; paste it back to your chatbot to fix."
      : "📋 Applied. Continuation copied — paste it back to continue." });
    if (!ok) logEvent({ type: "error", text: "Could not copy the continuation block." });
  }
  ta.value = "";
});

// New session
$("clipReset").addEventListener("click", () => {
  ($("clipPasteIn") as HTMLTextAreaElement).value = "";
  $("agentLog").innerHTML = "";
});
```
