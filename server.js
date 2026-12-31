// AlexaOpenCode — voice proxy between Alexa (Echo Show 15) and the local
// OpenCode server. Run with: bun server.js
//
// Flow: Alexa webhook -> map session -> prompt OpenCode -> poll for answer
// (max ~6.5s to fit Alexa's 8s limit) -> reply with speech + APL screen text.
// If OpenCode is still working, we say so and deliver the answer on the
// next utterance in the same Alexa session.

const config = require("./config.json");
const oc = require("./lib/opencode-client");
const sessions = require("./lib/session-store");
const { verifyRequest } = require("./lib/alexa-signature");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT || config.port);
const SKIP_SIGNATURE = process.env.SKIP_SIGNATURE_CHECK === "1";
sessions.configure({ idleMs: config.sessionIdleMs });

// ---------- formatting helpers ----------

function cleanForSpeech(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " [code block] ") // don't read code aloud
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_#>~|]/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateWords(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: false };
  const cut = text.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(" ");
  return { text: cut.slice(0, lastSpace > 0 ? lastSpace : maxChars), truncated: true };
}

// ---------- image extraction + serving registry ----------

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const MAX_IMAGES_PER_ANSWER = 3;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const IMAGE_TOKEN_TTL_MS = 60 * 60 * 1000; // tokens live 1h after registration

// token -> { file, mime, expires }. Only files resolved from OpenCode answers
// are ever served — no arbitrary filesystem access via this registry.
const imageRegistry = new Map();

function pruneImageRegistry() {
  const now = Date.now();
  for (const [k, v] of imageRegistry) if (v.expires < now) imageRegistry.delete(k);
}

function registerImage(filePath) {
  pruneImageRegistry();
  const token = crypto.randomBytes(8).toString("hex");
  imageRegistry.set(token, {
    file: filePath,
    mime: MIME_BY_EXT[path.extname(filePath).toLowerCase()],
    expires: Date.now() + IMAGE_TOKEN_TTL_MS,
  });
  return token;
}

/**
 * Extract local image references from an OpenCode answer.
 * Handles markdown images ![alt](path) and bare local file paths (Windows or
 * POSIX, ~ expanded). Remote URLs are ignored — per user, images always end
 * up as local files on the host first. Returns { text, images } where `text` has
 * resolved image references stripped and `images` is [{ token, file }]
 * (max MAX_IMAGES_PER_ANSWER).
 */
function extractImages(text) {
  const workspace = config.workspaceDir || process.cwd();
  let out = String(text || "");
  const images = [];
  const seen = new Set();

  const consider = (rawPath) => {
    if (images.length >= MAX_IMAGES_PER_ANSWER) return false;
    let p = String(rawPath || "").trim().replace(/^<|>$/g, "").split("#")[0].split("?")[0];
    if (!p || /^https?:\/\//i.test(p)) return false; // remote: not our case
    if (p.startsWith("~")) p = path.join(process.env.USERPROFILE || "", p.slice(1));
    if (!path.isAbsolute(p)) p = path.resolve(workspace, p);
    const ext = path.extname(p).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) return false;
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      return false; // file doesn't exist (yet) — leave the text untouched
    }
    if (!st.isFile() || st.size === 0 || st.size > MAX_IMAGE_BYTES) return false;
    const key = p.toLowerCase();
    if (seen.has(key)) return true; // already shown — strip the ref, don't re-register
    seen.add(key);
    images.push({ token: registerImage(p), file: p });
    return true;
  };

  // Markdown images: ![alt](path) or ![alt](path "title")
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (m, alt, src) => {
    if (/^https?:\/\//i.test(src.trim())) return m; // remote: leave untouched
    return consider(src) ? "" : alt || m; // drop if resolved, keep alt text otherwise
  });

  // Bare local paths anywhere in the text: C:\...\foo.png or /home/x/y.png
  out = out.replace(
    /(?:[A-Za-z]:[\\/]|\/|~[\\/])[^\s<>"'`|()]*\.(?:png|jpe?g|gif|webp)/gi,
    (m) => (consider(m) ? "" : m)
  );

  // Bare filenames with no directory component (e.g. "Gta-6-Logo.png" in
  // prose): try resolving against the workspace dir and the Downloads folder.
  const downloadsDir = path.join(process.env.USERPROFILE || "", "Downloads");
  out = out.replace(
    /(?<![A-Za-z0-9_\\/~.-])[\w][\w.-]*\.(?:png|jpe?g|gif|webp)\b/gi,
    (m) => {
      for (const dir of [workspace, downloadsDir]) {
        if (consider(path.join(dir, m))) return "";
      }
      return m; // not found anywhere — leave the mention in the text
    }
  );

  out = out.replace(/\n{3,}/g, "\n\n").trim();
  return { text: out, images };
}

// Minimal document for isolating what the device rejects:
// one Text, no ScrollView, no theme, fixed dp values only.
function aplDocumentMinimal(title, bodyText) {
  return {
    type: "APL",
    version: "1.8",
    mainTemplate: {
      items: [
        {
          type: "Container",
          width: "100vw",
          height: "100vh",
          items: [
            { type: "Text", text: title, fontSize: 32, color: "#FFFFFF", paddingLeft: 40, paddingTop: 30 },
            { type: "Text", text: bodyText, fontSize: 26, color: "#E0E0E0", paddingLeft: 40, paddingRight: 40, paddingTop: 20 },
          ],
        },
      ],
    },
  };
}

function aplDocument(title, bodyText, images = [], question = "") {
  if (config.aplMode === "minimal") return aplDocumentMinimal(title, bodyText);

  const base = String(config.publicBaseUrl || "").replace(/\/$/, "");
  const imgSources = images.map((im) => `${base}/img/${config.webhookSecret}/${im.token}`);

  const titleItem = { type: "Text", style: "titleStyle", text: title, paddingLeft: 40, paddingTop: 24 };

  // DEVICE-PROVEN LAYOUT ONLY (Echo Show 15): plain column Container with
  // Text/Image children and vw/vh sizing. The previous ScrollView +
  // calc(100vh - 84dp) scaffold rendered title-only on the device (content
  // area blank — confirmed on welcome screen AND text answers), and a row +
  // nested ScrollViews around images rendered black with no image fetch at
  // all. Do NOT reintroduce ScrollView / calc() / percentage sizing here.
  const multi = imgSources.length > 1;
  let questionForScreen = String(question || "").trim();
  if (questionForScreen.length > 200) questionForScreen = questionForScreen.slice(0, 200) + "…";
  let bodyForScreen = String(bodyText || "").trim();
  if (bodyForScreen.length > 700) bodyForScreen = bodyForScreen.slice(0, 700) + "…";
  const content = {
    type: "Container",
    direction: "column",
    width: "100vw",
    alignItems: multi ? "center" : "stretch",
    items: [
      ...(questionForScreen
        ? [{
            type: "Text",
            style: "questionStyle",
            text: `Vous : ${questionForScreen}`,
            paddingLeft: 40,
            paddingRight: 40,
            paddingTop: 10,
          }]
        : []),
      ...(bodyForScreen
        ? [{
            type: "Text",
            style: "bodyStyle",
            text: bodyForScreen,
            paddingLeft: 40,
            paddingRight: 40,
            paddingTop: 10,
          }]
        : []),
      ...imgSources.map((src) => ({
        type: "Image",
        source: src,
        scale: "best-fit",
        width: multi ? "90vw" : "70vw",
        height: multi ? "38vh" : "55vh",
        paddingTop: 10,
      })),
    ],
  };

  return {
    type: "APL",
    version: "1.8",
    theme: "dark",
    styles: {
      titleStyle: { fontSize: 32, fontWeight: "bold", color: "#FFFFFF" },
      questionStyle: { fontSize: 26, lineHeight: "34dp", color: "#7FD1FF" },
      bodyStyle: { fontSize: 26, lineHeight: "34dp", color: "#E0E0E0" },
    },
    mainTemplate: {
      items: [
        {
          type: "Container",
          width: "100vw",
          height: "100vh",
          alignItems: "stretch",
          items: [titleItem, content],
        },
      ],
    },
  };
}

// Display.RenderTemplate fallback: older Template runtime, far more
// forgiving than APL on this device. BodyTemplate1 = title + primary text.
function renderTemplateDirective(title, bodyText) {
  const maxTemplateChars = 700; // be safe with template text limits
  let text = bodyText;
  if (text.length > maxTemplateChars) text = text.slice(0, maxTemplateChars) + "…";
  return {
    type: "Display.RenderTemplate",
    template: {
      type: "BodyTemplate1",
      token: "opencodeAnswer",
      title: title || "OpenCode",
      textContent: {
        primaryText: { type: "PlainText", text },
      },
    },
  };
}

// Ask Alexa to keep the mic open and capture the next utterance straight into
// the Query slot — no carrier phrase needed ("ask" / "dis-moi" etc.).
// Requires AskOpencodeIntent to declare a dialog block in the interaction model.
function elicitQueryDirective() {
  return {
    type: "Dialog.ElicitSlot",
    slotToElicit: "Query",
    updatedIntent: {
      name: "AskOpencodeIntent",
      confirmationStatus: "NONE",
      // NB: no "value" on the slot — Amazon's documented ElicitSlot example
      // omits it when the slot isn't filled yet; an empty string can fail
      // validation and make the device reject the whole directive.
      slots: {
        Query: { name: "Query", confirmationStatus: "NONE" },
      },
    },
  };
}

function alexaResponse({ speech, displayTitle, displayBody, displayImages = [], displayQuestion = "", elicit = false }) {
  const response = {
    outputSpeech: { type: "PlainText", text: speech },
    shouldEndSession: false,
  };
  if (displayBody !== undefined) {
    const mode = config.screenMode || (config.useApl ? "apl" : "none");
    if (mode === "template") {
      response.directives = [renderTemplateDirective(displayTitle || "OpenCode", displayBody)];
    } else if (mode === "apl") {
      const directive = {
        type: "Alexa.Presentation.APL.RenderDocument",
        token: "opencodeAnswer",
        document: aplDocument(displayTitle || "OpenCode", displayBody, displayImages, displayQuestion),
      };
      response.directives = [directive];
      // Debug: dump the exact outgoing directive so we can validate it against
      // the APL schema offline when a document gets rejected on-device.
      try {
        fs.writeFileSync(
          path.join(__dirname, "debug-apl-last.json"),
          JSON.stringify(directive, null, 2)
        );
        console.log(
          `[${new Date().toISOString()}] [apl] RenderDocument dumped (${displayImages.length} image(s))`
        );
      } catch (e) {
        console.log(`[${new Date().toISOString()}] [apl] dump failed: ${e.message}`);
      }
    }
  }
  // Gated by config.elicitQuery: real Echo devices reject Dialog.ElicitSlot
  // unless the interaction model declares a dialog block. Flip to true once
  // the model build with the dialog block is confirmed on-device.
  if (elicit && config.elicitQuery === true) {
    response.directives = [...(response.directives || []), elicitQueryDirective()];
  }
  return { version: "1.0", response };
}

// ---------- simple per-IP rate limit (crude memory guard) ----------

const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 60; // requests per minute per IP
const rateBuckets = new Map(); // ip -> { count, windowStart }

function rateLimited(ip) {
  const now = Date.now();
  let b = rateBuckets.get(ip);
  if (!b || now - b.windowStart > RATE_WINDOW_MS) {
    b = { count: 0, windowStart: now };
    rateBuckets.set(ip, b);
  }
  b.count++;
  // Opportunistic cleanup when the map grows large.
  if (rateBuckets.size > 10_000) {
    for (const [k, v] of rateBuckets) {
      if (now - v.windowStart > RATE_WINDOW_MS) rateBuckets.delete(k);
    }
  }
  return b.count > RATE_MAX;
}

// ---------- detached pending answers (survive Alexa session restarts) ----------
// Alexa sends SessionEndedRequest between turns on the device and a NEW
// sessionId on the next LaunchRequest, so session-keyed pending state dies.
// Finished background answers are therefore also stored per Amazon userId
// (stable across sessions) and delivered on the next Launch/Intent.

const DETACHED_TTL_MS = 10 * 60 * 1000;
const detachedPending = new Map(); // userId -> { answer, question, ts }

function storeDetachedAnswer(userId, answer, question = "") {
  if (!userId || !answer) return;
  detachedPending.set(userId, { answer, question, ts: Date.now() });
  console.log(
    `[${new Date().toISOString()}] [pending] stored detached answer for user ${userId} (${answer.length} chars)`
  );
}

function takeDetachedAnswer(userId) {
  if (!userId) return null;
  const rec = detachedPending.get(userId);
  detachedPending.delete(userId);
  if (!rec) return null;
  if (Date.now() - rec.ts > DETACHED_TTL_MS) {
    console.log(`[${new Date().toISOString()}] [pending] dropped expired detached answer for user ${userId}`);
    return null;
  }
  console.log(`[${new Date().toISOString()}] [pending] delivering detached answer to user ${userId}`);
  return rec; // { answer, question }
}

function dropDetachedAnswer(userId) {
  if (userId) detachedPending.delete(userId);
}

// ---------- request handling ----------

function extractUtterance(request) {
  const intent = request?.intent || {};
  const slot = intent.slots?.Query || intent.slots?.query;
  if (slot?.value) return String(slot.value).trim();
  // Fallback: some configurations put raw text here.
  if (intent.inputs?.captured) {
    const c = Array.isArray(intent.inputs.captured) ? intent.inputs.captured[0] : intent.inputs.captured;
    if (c?.value) return String(c.value).trim();
  }
  return "";
}

async function handleIntent(alexaSessionId, utterance, userId) {
  const entry = sessions.touch(alexaSessionId);
  entry.userId = userId;

  // 1. Deliver a previously finished background answer first.
  if (entry.pending) {
    const pending = entry.pending;
    entry.pending = null;
    if (pending.status === "done") {
      dropDetachedAnswer(userId); // same answer is also in the detached bucket — don't deliver twice
      return finalAnswerResponse(pending.answer, { question: pending.question });
    }
    // still running in the background — keep polling, tell the user
    pollInBackground(entry);
    return alexaResponse({
      speech: "Je travaille toujours dessus. Redemandez-moi dans un instant.",
      displayTitle: "OpenCode",
      displayBody: "Traitement de votre demande…",
      displayQuestion: pending.question,
    });
  }

  // 1b. Deliver an answer that finished in a PREVIOUS Alexa session
  //     (SessionEndedRequest wiped the session entry, but not this bucket).
  const detached = takeDetachedAnswer(userId);
  if (detached) {
    return finalAnswerResponse(detached.answer, {
      question: detached.question,
      prefix: "Voici la réponse à votre dernière demande.",
      suffix: utterance
        ? "Votre nouvelle question n'a pas été traitée — reposez-la dans un instant."
        : null,
    });
  }

  if (!utterance) {
    return alexaResponse({
      speech: "Je n'ai pas compris. Réessayez.",
      displayTitle: "OpenCode",
      displayBody: "Je n'ai pas compris — réessayez.",
      elicit: true,
    });
  }

  // 2. Make sure we have an OpenCode session. On the first prompt of a new
  //    session, prepend a French instruction so all replies come back in French.
  let promptText = utterance;
  if (!entry.ocSessionId) {
    entry.ocSessionId = await oc.createSession();
    promptText =
      "Réponds toujours en français, de façon concise (ta réponse sera lue à voix haute).\n" +
      "Quand tu veux afficher une image, inclus-la en markdown avec son chemin absolu : " +
      "![description](C:\\chemin\\vers\\image.png)\n\n" +
      utterance;
  }

  // 3. Send the prompt and wait briefly for the answer.
  const afterTs = Date.now();
  await oc.sendPrompt(entry.ocSessionId, promptText);
  const result = await oc.waitForAnswer(entry.ocSessionId, afterTs, config.answerTimeoutMs, config.pollIntervalMs);

  if (result.completed && result.text) {
    return finalAnswerResponse(result.text, { question: utterance });
  }

  // 4. Not done in time — keep polling in the background, deliver next turn.
  entry.pending = { status: "running", afterTs, question: utterance };
  pollInBackground(entry);
  return alexaResponse({
    speech: "C'est noté, j'ai une réponse très bientôt — redemandez-moi dans un instant.",
    displayTitle: "OpenCode",
    displayBody: "Traitement de votre demande…",
    displayQuestion: utterance,
  });
}

function finalAnswerResponse(answerText, opts = {}) {
  // Pull any local images out of the answer first; they get stripped from both
  // the spoken text and the on-screen body, then rendered via /img/ tokens.
  const { text: stripped, images } = extractImages(answerText);
  if (images.length) {
    console.log(`[img] extracted ${images.length} image(s): ${images.map((i) => i.file).join(", ")}`);
  } else if (/!\[|\.(?:png|jpe?g|gif|webp)\b/i.test(answerText)) {
    console.log("[img] answer mentions an image but nothing was resolved — check the path/file exists");
  }
  const speechFull = cleanForSpeech(stripped);
  const { text: speech, truncated } = truncateWords(speechFull, 700);
  let spoken = truncated ? `${speech} La réponse complète est affichée à l'écran.` : speech;
  if (opts.prefix) spoken = `${opts.prefix} ${spoken}`;
  if (images.length) {
    spoken += images.length > 1
      ? " Voici les images affichées à l'écran."
      : " Voici l'image affichée à l'écran.";
  }
  if (opts.suffix) spoken += ` ${opts.suffix}`;
  const body = truncateWords(stripped, 4000).text;
  return alexaResponse({
    speech: spoken,
    displayTitle: "OpenCode",
    displayBody: body,
    displayImages: images,
    displayQuestion: opts.question || "",
    elicit: true, // mic re-opens for the next question, no magic words needed
  });
}

/** Continue polling in the background after we've already replied. */
function pollInBackground(entry) {
  const afterTs = entry.pending?.afterTs ?? Date.now();
  oc.waitForAnswer(entry.ocSessionId, afterTs, 10 * 60 * 1000, config.pollIntervalMs)
    .then((result) => {
      // Entry may have expired; only store if still present.
      if (sessions.get(entryKey(entry)) !== entry) return;
      const question = entry.pending?.question || "";
      entry.pending = result.text
        ? { status: "done", answer: result.text, question }
        : null;
      // Also keep a copy per Amazon userId so it survives SessionEndedRequest.
      if (result.text) storeDetachedAnswer(entry.userId, result.text, question);
    })
    .catch(() => {
      if (entry.pending && sessions.get(entryKey(entry)) === entry) entry.pending = null;
    });
}

// We need the alexa session id back from the entry for expiry checks.
const keyByEntry = new WeakMap();
function entryKey(entry) {
  return keyByEntry.get(entry);
}

async function handleRequest(body) {
  const request = body.request || {};
  const type = request.type;
  const alexaSessionId = body.session?.sessionId || "fallback-session";
  // Stable per Amazon account across Alexa sessions — keys the detached
  // pending-answer bucket (sessionIds change on every LaunchRequest).
  const userId = body.context?.User?.userId || null;
  const entry = sessions.touch(alexaSessionId);
  entry.userId = userId;
  keyByEntry.set(entry, alexaSessionId);

  if (type === "SessionEndedRequest") {
    sessions.remove(alexaSessionId);
    return { version: "1.0", response: { shouldEndSession: true } };
  }

  if (type === "LaunchRequest") {
    // A background answer may have finished while the session was closed.
    const detached = takeDetachedAnswer(userId);
    if (detached) {
      return finalAnswerResponse(detached.answer, {
        question: detached.question,
        prefix: "Voici la réponse à votre dernière demande.",
      });
    }
    return alexaResponse({
      speech: "Bonjour, voici votre assistant OpenCode. Posez-moi une question.",
      displayTitle: "OpenCode",
      displayBody: "Posez-moi n'importe quelle question — je la transmets à votre serveur OpenCode.",
      elicit: true,
    });
  }

  if (type === "IntentRequest") {
    const utterance = extractUtterance(request);
    return handleIntent(alexaSessionId, utterance, userId);
  }

  return alexaResponse({ speech: "Désolé, je n'ai pas compris cette demande." });
}

// ---------- HTTP server ----------

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, time: new Date().toISOString() });
    }

    // Image serving for APL responses: GET /img/<secret>/<token>.
    // Secret-gated like the webhook; only files registered from OpenCode
    // answers are reachable (random tokens -> absolute paths in memory).
    if (req.method === "GET" && url.pathname.startsWith("/img/")) {
      const rest = url.pathname.slice("/img/".length);
      const slash = rest.indexOf("/");
      const secret = slash >= 0 ? rest.slice(0, slash) : "";
      const token = slash >= 0 ? rest.slice(slash + 1) : "";
      const imgIp = req.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
      console.log(`[${new Date().toISOString()}] [img] request: token=${token || "(none)"} ip=${imgIp}`);
      if (!config.webhookSecret || secret !== config.webhookSecret) {
        console.log(`[${new Date().toISOString()}] [img] rejecting request: bad secret`);
        return new Response("Forbidden", { status: 403 });
      }
      const entry = imageRegistry.get(token);
      if (!entry || entry.expires < Date.now()) {
        console.log(
          `[${new Date().toISOString()}] [img] 404: token ${token} ${entry ? "expired" : "unknown"} (registry size ${imageRegistry.size})`
        );
        return new Response("Not found", { status: 404 });
      }
      try {
        const data = await Bun.file(entry.file).arrayBuffer();
        console.log(`[${new Date().toISOString()}] [img] served ${path.basename(entry.file)} (${Math.round(data.byteLength / 1024)} KB)`);
        return new Response(data, {
          headers: {
            "Content-Type": entry.mime,
            "Cache-Control": "private, max-age=3600",
          },
        });
      } catch {
        return new Response("Not found", { status: 404 });
      }
    }

    if (req.method !== "POST" || (url.pathname !== "/alexa/webhook" && !url.pathname.startsWith("/alexa/webhook/"))) {
      // Log stray GETs (e.g. a malformed image URL from the device) — was silent before.
      if (req.method === "GET") {
        console.log(`[${new Date().toISOString()}] [http] unmatched GET ${url.pathname}`);
      }
      return new Response("Not found", { status: 404 });
    }

    // Shared-secret gate. Accepted forms (path segment is the robust one —
    // Alexa always preserves it; query params may be stripped):
    //   POST /alexa/webhook/<secret>
    //   POST /alexa/webhook?s=<secret>
    const pathSecret = url.pathname.startsWith("/alexa/webhook/")
      ? decodeURIComponent(url.pathname.slice("/alexa/webhook/".length))
      : null;
    const querySecret = url.searchParams.get("s");
    if (config.webhookSecret && pathSecret !== config.webhookSecret && querySecret !== config.webhookSecret) {
      console.log(`[${new Date().toISOString()}] [alexa] rejecting request: bad webhook secret (path=${url.pathname} hasQuery=${url.search || "none"})`);
      return new Response("Forbidden", { status: 403 });
    }

    const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim() ||
      req.headers.get("cf-connecting-ip") || "unknown";
    if (rateLimited(ip)) {
      console.log(`[${new Date().toISOString()}] [alexa] rate limit hit for ${ip}`);
      return new Response("Too many requests", { status: 429 });
    }

    const rawBody = await req.text();
    const ts = new Date().toISOString();

    // Signature check. With signatureStrict (config) a failed verification is
    // rejected with 403; otherwise it is log-only (fallback if something ever
    // breaks). Either way we log the verdict and capture failures for analysis.
    if (config.verifySignature && !SKIP_SIGNATURE) {
      const headers = {};
      req.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
      let verdict;
      try {
        verdict = await verifyRequest({ headers, rawBody });
      } catch (e) {
        console.log(`[${ts}] [alexa] signature check threw: ${String(e.message || e)}`);
      }
      if (verdict && !verdict.ok) {
        console.log(`[${ts}] [alexa] signature verdict: FAILED (${verdict.reason})`);
        // Capture the full request for offline analysis.
        try {
          fs.writeFileSync(
            path.join(__dirname, "debug-last-request.json"),
            JSON.stringify({ ts, headers, rawBody }, null, 2)
          );
          console.log(`[${ts}] [alexa] captured failed request -> debug-last-request.json`);
        } catch { /* ignore */ }
        if (config.signatureStrict !== false) {
          console.log(`[${ts}] [alexa] rejecting request: signature verification failed`);
          return new Response("Forbidden", { status: 403 });
        }
      } else if (verdict) {
        console.log(`[${ts}] [alexa] signature verdict: OK`);
      }
    }

    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      console.log(`[${ts}] [alexa] bad JSON on ${url.pathname}`);
      return new Response("Bad request", { status: 400 });
    }

    // Reject requests not originating from our skill (if the field is present).
    const reqAppId = body.context?.System?.application?.applicationId;
    if (reqAppId && config.applicationId && reqAppId !== config.applicationId) {
      console.log(`[${ts}] [alexa] rejecting request for unknown skill ${reqAppId}`);
      return new Response("Forbidden", { status: 403 });
    }

    const reqType = body.request?.type || "unknown";
    const sessionId = body.session?.sessionId || "-";
    console.log(`[${ts}] [alexa] <- ${reqType} session=${sessionId.slice(-12)}`);
    if (reqType === "IntentRequest") {
      console.log(`[${ts}] [alexa] intent detail: ${JSON.stringify(body.request).slice(0, 1500)}`);
    }

    try {
      const response = await handleRequest(body);
      console.log(`[${ts}] [alexa] -> replied (${reqType})`);
      return Response.json(response);
    } catch (e) {
      console.log(`[${ts}] [alexa] ERROR handling ${reqType}:`, e);
      return Response.json(
        alexaResponse({
          speech: "Désolé, un problème est survenu avec votre serveur OpenCode.",
          displayTitle: "OpenCode",
          displayBody: `Error: ${String(e.message || e).slice(0, 500)}`,
        })
      );
    }
  },
});

console.log(`AlexaOpenCode proxy listening on http://0.0.0.0:${server.port}`);
console.log(`  webhook:      POST /alexa/webhook/<secret>`);
console.log(`  images:       GET /img/<secret>/<token>`);
console.log(`  signature:    ${config.verifySignature && !SKIP_SIGNATURE ? `ON (${config.signatureStrict !== false ? "strict — rejects on failure" : "log-only"})` : "OFF (test mode)"}`);
console.log(`  appId:        ${config.applicationId}`);

// Exported for smoke tests (requiring this module also starts the server).
module.exports = { extractImages, aplDocument };