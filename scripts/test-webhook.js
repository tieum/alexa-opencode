// Simulated Alexa requests against the local webhook (signature check off).
const BASE = "http://127.0.0.1:8787/alexa/webhook";
const SESSION = { new: false, sessionId: "amzn1.echo-api.session.test123", application: { applicationId: "amzn1.ask.skill.test" } };
const CONTEXT = { System: { device: { deviceId: "test" }, user: { id: "test" }, application: { applicationId: "amzn1.ask.skill.test" } } };

async function send(label, request) {
  const body = { version: "1.0", session: SESSION, context: CONTEXT, request: { requestId: `req-${Date.now()}`, timestamp: new Date().toISOString(), locale: "en-US", ...request } };
  const t0 = Date.now();
  const res = await fetch(BASE, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json();
  console.log(`\n== ${label} -> ${res.status} in ${Date.now() - t0}ms`);
  const r = json.response || {};
  console.log("speech:", r.outputSpeech?.text ?? "(none)");
  console.log("shouldEndSession:", r.shouldEndSession);
  const directive = r.directives?.find((d) => d.type === "Alexa.Presentation.APL.RenderDocument");
  if (directive) {
    const texts = JSON.stringify(directive.document).match(/"text":"([^"]{0,120})/g) || [];
    console.log("APL text parts:", texts.slice(0, 4).join(" | "));
  }
}

(async () => {
  await send("Launch", { type: "LaunchRequest" });
  await send("Intent (quick)", { type: "IntentRequest", intent: { name: "AskOpencodeIntent", slots: { Query: { name: "Query", value: "Reply with exactly one word: PONG" } } } });
  await send("Follow-up (context check)", { type: "IntentRequest", intent: { name: "AskOpencodeIntent", slots: { Query: { name: "Query", value: "What did I just ask you? Answer in one short sentence." } } } });
  await send("SessionEnded", { type: "SessionEndedRequest", reason: "USER_INITIATED" });
})().catch((e) => console.error(e));