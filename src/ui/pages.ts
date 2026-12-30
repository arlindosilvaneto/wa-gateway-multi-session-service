export interface TenantPageData {
  tenantId: string;
  displayName: string | null;
  desiredState: string;
}

/** Server-rendered pairing page. Token travels in ?token= and stays in JS memory. */
export function tenantPage(data: TenantPageData): string {
  const heading = data.displayName ? escapeHtml(data.displayName) : "WhatsApp pairing";
  const title = data.displayName ? `${escapeHtml(data.displayName)} — WhatsApp pairing` : "WhatsApp pairing";
  const pausedNote =
    data.desiredState === "PAUSED" ? "Messaging is paused. Resume when you are ready to reconnect." : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="referrer" content="no-referrer" />
<title>${title}</title>
<style>
:root {
  --bg: #edf0f4;
  --card: #ffffff;
  --ink: #1b2432;
  --muted: #5b6a7f;
  --line: #dfe5ec;
  --accent: #1a6ff5;
  --accent-ink: #ffffff;
  --danger: #b3261e;
  --danger-bg: #fdecea;
  --ok: #1e7e34;
  --wait: #9a6a00;
  --bad: #b3261e;
  --radius: 16px;
  color-scheme: light;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  background: var(--bg);
  color: var(--ink);
  line-height: 1.5;
}
.page { max-width: 640px; margin: 0 auto; padding: 2rem 1rem 3rem; }
.eyebrow {
  margin: 0 0 0.35rem;
  font-size: 0.78rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
}
h1 { margin: 0 0 0.35rem; font-size: 1.65rem; line-height: 1.2; letter-spacing: -0.01em; }
.lede { margin: 0 0 1.25rem; color: var(--muted); max-width: 52ch; }
.card {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: 0 1px 2px rgba(16, 24, 40, 0.06);
  padding: 1.1rem 1.25rem;
  margin-bottom: 1rem;
}
.card h2 { margin: 0 0 0.6rem; font-size: 1rem; }
.status-row { display: flex; align-items: center; gap: 0.6rem; }
.dot { display: inline-block; width: 12px; height: 12px; border-radius: 50%; flex: none; background: var(--wait); }
.dot.ok { background: var(--ok); }
.dot.wait { background: var(--wait); }
.dot.bad { background: var(--bad); }
.dot.wait.pulse { animation: pulse 1.6s ease-in-out infinite; }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
@media (prefers-reduced-motion: reduce) { .dot.wait.pulse { animation: none; } }
#status { font-size: 1.05rem; }
#sub { margin-top: 0.35rem; color: var(--muted); font-size: 0.92rem; }
#sub:empty { display: none; }
.qr-wrap {
  display: grid;
  place-items: center;
  background: #fff;
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 1rem;
  margin: 0.75rem auto;
  max-width: 320px;
}
#qr { width: 264px; height: 264px; max-width: 100%; display: block; }
#qr[src=""] { visibility: hidden; }
.steps { margin: 0.75rem 0 0; padding-left: 1.25rem; color: var(--muted); font-size: 0.92rem; }
.steps li { margin: 0.2rem 0; }
.hint { margin: 0.6rem 0 0; font-size: 0.85rem; color: var(--muted); }
.btn-row { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.25rem; }
button {
  appearance: none;
  font: inherit;
  font-weight: 600;
  border-radius: 10px;
  border: 1px solid transparent;
  padding: 0.6rem 1rem;
  min-height: 44px;
  cursor: pointer;
}
button:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
button:disabled { opacity: 0.6; cursor: wait; }
.btn-primary { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
.btn-secondary { background: #f2f5f9; color: var(--ink); border-color: var(--line); }
.btn-danger { background: var(--danger-bg); color: var(--danger); border-color: #f3c1bd; }
.btn-block { width: 100%; margin-top: 0.5rem; }
#msg { margin-top: 0.7rem; min-height: 1.5em; font-size: 0.92rem; color: var(--ink); }
#msg:empty { display: none; }
#msg.error { color: var(--danger); }
#msg.success { color: var(--ok); }
.footer { color: var(--muted); font-size: 0.82rem; margin-top: 1.25rem; }
@media (max-width: 480px) {
  .page { padding-top: 1.25rem; }
  h1 { font-size: 1.4rem; }
  .btn-row button { flex: 1 1 45%; }
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #13171e;
    --card: #1d232e;
    --ink: #eef2f7;
    --muted: #a9b4c4;
    --line: #313a48;
    color-scheme: dark;
  }
  .btn-secondary { background: #28303d; color: var(--ink); }
  .btn-danger { background: #3a2221; border-color: #6b3532; color: #f2b8b5; }
  .steps { color: var(--muted); }
}
</style>
</head>
<body>
<div class="page">
  <header>
    <p class="eyebrow">WhatsApp connection</p>
    <h1>${heading}</h1>
    <p class="lede">Pair this workspace with WhatsApp, check its connection, and pause or switch phones when staff need it.</p>
  </header>
  <main>
    <section class="card" aria-labelledby="status-heading">
      <h2 id="status-heading">Connection status</h2>
      <div class="status-row">
        <span id="dot" class="dot wait pulse" aria-hidden="true"></span>
        <strong id="status" role="status" aria-live="polite">Checking…</strong>
      </div>
      <div id="sub" aria-live="polite">${escapeHtml(pausedNote)}</div>
    </section>

    <section class="card" id="qrcard" aria-labelledby="qr-heading">
      <h2 id="qr-heading">Pair with QR</h2>
      <div class="qr-wrap"><img id="qr" src="" alt="WhatsApp pairing QR code" /></div>
      <ol class="steps">
        <li>Open WhatsApp on the phone you want to connect.</li>
        <li>Go to Settings &gt; Linked devices &gt; Link a device.</li>
        <li>Scan the code above. It refreshes automatically while disconnected.</li>
      </ol>
      <p class="hint">Only this tenant&apos;s staff should scan this code. It links your WhatsApp number to this workspace.</p>
    </section>

    <section class="card" aria-labelledby="controls-heading">
      <h2 id="controls-heading">Session controls</h2>
      <div class="btn-row">
        <button type="button" class="btn-primary" data-action="start">Resume</button>
        <button type="button" class="btn-secondary" data-action="stop">Pause</button>
        <button type="button" class="btn-secondary" data-action="restart">Restart</button>
        <button type="button" class="btn-danger" data-action="logout">Disconnect</button>
      </div>
      <button type="button" class="btn-secondary btn-block" id="switch">Switch phone…</button>
      <div id="msg" role="status" aria-live="polite"></div>
      <noscript><p class="hint">Status updates and buttons need JavaScript. Your connection stays as it is.</p></noscript>
    </section>
  </main>
  <footer class="footer">This page shows only your own tenant. Pause keeps your login; Disconnect unlinks the phone.</footer>
</div>
<script>
const token = new URLSearchParams(location.search).get("token") || "";
const tenantId = ${JSON.stringify(data.tenantId)};
const api = (path, opts) => fetch(path, Object.assign({ headers: { "Authorization": "Bearer " + token } }, opts));
const dot = document.getElementById("dot");
const statusEl = document.getElementById("status");
const subEl = document.getElementById("sub");
const qrCard = document.getElementById("qrcard");
const qrImg = document.getElementById("qr");
const msgEl = document.getElementById("msg");
const buttons = Array.from(document.querySelectorAll("button[data-action]")).concat([document.getElementById("switch")]);
function setBusy(busy) { buttons.forEach((b) => { b.disabled = busy; }); }
function say(text, kind) {
  msgEl.textContent = text;
  msgEl.className = kind || "";
  msgEl.id = "msg";
}
function describe(status, desiredState) {
  if (status === "CONNECTED") return desiredState === "PAUSED"
    ? "Connected, but messaging is paused by you. Resume to receive messages."
    : "Connected. New WhatsApp messages will flow to your workspace.";
  if (status === "CONNECTING") return "Connecting to WhatsApp. This usually takes a few seconds.";
  if (desiredState === "PAUSED") return "Paused by you. Your login is kept; resume when ready.";
  return "Not connected. Scan the QR code above with the phone you want to link.";
}
async function refresh() {
  try {
    const res = await api("/v1/tenants/" + tenantId + "/status");
    if (!res.ok) return;
    const s = await res.json();
    const up = s.status === "CONNECTED";
    dot.className = "dot " + (up ? "ok" : s.status === "CONNECTING" ? "wait pulse" : "bad");
    statusEl.textContent = s.status + (s.desiredState === "PAUSED" ? " (paused by you)" : "");
    subEl.textContent = describe(s.status, s.desiredState);
    qrCard.style.display = up ? "none" : "";
    if (!up) qrImg.src = "/ui/tenants/" + tenantId + "/qr.png?token=" + encodeURIComponent(token) + "&t=" + Date.now();
  } catch (e) { /* keep last state on transient errors */ }
}
document.querySelectorAll("button[data-action]").forEach((b) => {
  b.addEventListener("click", async () => {
    setBusy(true);
    try {
      const r = await api("/v1/tenants/" + tenantId + "/session/" + b.dataset.action, { method: "POST" });
      say(r.ok ? "Done." : "Failed: " + (await r.text()), r.ok ? "success" : "error");
    } catch (e) {
      say("Request failed. Check your connection and try again.", "error");
    } finally {
      setBusy(false);
      refresh();
    }
  });
});
document.getElementById("switch").addEventListener("click", async () => {
  if (!confirm("Switch to another phone? Messaging pauses and the old phone is unlinked.")) return;
  setBusy(true);
  try {
    const r = await api("/v1/tenants/" + tenantId + "/session/switch-phone", { method: "POST" });
    say(r.ok ? "Scan the new QR with your new phone." : "Failed: " + (await r.text()), r.ok ? "success" : "error");
  } catch (e) {
    say("Request failed. Check your connection and try again.", "error");
  } finally {
    setBusy(false);
    refresh();
  }
});
qrImg.addEventListener("error", () => { qrImg.removeAttribute("src"); });
setInterval(refresh, 5000);
refresh();
</script>
</body>
</html>`;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
