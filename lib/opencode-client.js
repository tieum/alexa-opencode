// OpenCode server client.
// Credentials are read live from ~/.local/state/opencode/service.json
// (the password is regenerated on every server start, so never cache it).

const fs = require("fs");
const path = require("path");

const SERVICE_JSON = path.join(process.env.USERPROFILE, ".local", "state", "opencode", "service.json");

function getCredentials() {
  const svc = JSON.parse(fs.readFileSync(SERVICE_JSON, "utf8"));
  if (!svc.url || !svc.password) throw new Error("service.json missing url/password");
  return {
    baseUrl: svc.url.replace(/\/$/, ""),
    auth: Buffer.from(`opencode:${svc.password}`).toString("base64"),
  };
}

async function api(method, urlPath, body, timeoutMs = 10000) {
  const { baseUrl, auth } = getCredentials();
  const res = await fetch(baseUrl + urlPath, {
    method,
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`OpenCode API ${method} ${urlPath} -> ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

/** Create a fresh OpenCode session. Returns its id. */
async function createSession() {
  const res = await api("POST", "/api/session", {});
  const id = res?.data?.id ?? res?.id;
  if (!id) throw new Error("OpenCode: no session id in create response");
  return id;
}

/** Send a prompt (fire-and-forget on the server side). */
async function sendPrompt(sessionId, text) {
  await api("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, { text });
}

/** Fetch all messages for a session (newest first). */
async function getMessages(sessionId) {
  const res = await api("GET", `/api/session/${encodeURIComponent(sessionId)}/message`);
  return res?.data ?? [];
}

/** Extract plain text from an assistant message (skips reasoning/tool parts). */
function assistantText(msg) {
  if (!msg || msg.type !== "assistant" || !Array.isArray(msg.content)) return "";
  return msg.content
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n")
    .trim();
}

/** True if a message part is a tool call that hasn't finished. */
function hasRunningTool(msg) {
  if (!msg || !Array.isArray(msg.content)) return false;
  return msg.content.some(
    (c) => c.type === "tool" && c.state && ["running", "pending", "queued"].includes(c.state.status)
  );
}

/**
 * Poll until the session goes idle after `afterTs` (ms epoch).
 * Resolves with { completed: boolean, text: string }.
 */
async function waitForAnswer(sessionId, afterTs, timeoutMs, pollIntervalMs = 700) {
  const deadline = Date.now() + timeoutMs;
  let lastText = "";
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollIntervalMs));
    let messages;
    try {
      messages = await getMessages(sessionId);
    } catch {
      continue; // transient error — keep polling until deadline
    }
    // Messages are newest-first. An "idle" message newer than our prompt
    // means the session finished processing.
    const idle = messages.find((m) => m.type === "idle");
    const assistantMsgs = messages.filter(
      (m) => m.type === "assistant" && (m.time?.created ?? 0) >= afterTs - 1000
    );
    const texts = assistantMsgs.map(assistantText).filter(Boolean);
    if (texts.length) lastText = texts.join("\n\n");

    const sessionIdle = idle && (idle.time?.created ?? 0) >= afterTs - 1000;
    const allDone =
      assistantMsgs.length > 0 &&
      assistantMsgs.every((m) => m.time?.completed && !hasRunningTool(m));

    if (sessionIdle || allDone) {
      return { completed: true, text: lastText };
    }
  }
  return { completed: false, text: lastText };
}

module.exports = { createSession, sendPrompt, getMessages, waitForAnswer, assistantText };