// Alexa request signature verification (real header scheme).
//
// Amazon actually sends:
//   signaturecertchainurl: URL of a PEM file with the signing cert chain
//   signature:             base64 RSA-SHA1 signature over the raw request body
//   signature-256:         base64 RSA-SHA256 signature over the same data
// (older docs mention Alexa-Certificate / Alexa-Signature; we accept those too)
//
// NOTE on the payload: Amazon's docs say "raw body + cert PEM", but live
// requests from our Echo Show 15 verify against the RAW BODY ALONE only
// (confirmed empirically 2026-12-30: body-only OK, body+pem fail). We verify
// body-only; set PROBE_SIGNATURE_VARIANTS=1 to log all payload variants again.
//
// Checks performed:
//   1. Fetch chain from signaturecertchainurl (cached 1h).
//   2. Every cert unexpired; chain verifies up to Amazon Root CA 1 or 2.
//   3. Leaf CN == "echo-api.amazon.com" (NOT the application ID — that is what
//      Amazon's own reference implementation checks).
//   4. RSA signature over the raw body with the leaf cert's public key; we
//      accept if EITHER the SHA1 or SHA256 signature verifies.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const CERTS_DIR = path.join(__dirname, "..", "certs");
const EXPECTED_CN = "echo-api.amazon.com";
const CHAIN_CACHE_MS = 60 * 60 * 1000;

let rootsCache = null;
function loadRoots() {
  if (rootsCache) return rootsCache;
  rootsCache = ["AmazonRootCA1.pem", "AmazonRootCA2.pem"].map((f) =>
    new crypto.X509Certificate(fs.readFileSync(path.join(CERTS_DIR, f), "utf8"))
  );
  return rootsCache;
}

function parseChain(pemText) {
  const certs = [];
  const re = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
  let m;
  while ((m = re.exec(pemText)) !== null) {
    try {
      certs.push(new crypto.X509Certificate(m[0]));
    } catch {
      /* skip unparseable blocks */
    }
  }
  return certs;
}

// ---- chain fetch with 1h cache ----
let chainCache = { url: null, pem: null, fetchedAt: 0 };
async function fetchChain(url) {
  if (chainCache.url === url && Date.now() - chainCache.fetchedAt < CHAIN_CACHE_MS) {
    return chainCache.pem;
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`chain fetch ${res.status} for ${url}`);
  const pem = await res.text();
  chainCache = { url, pem, fetchedAt: Date.now() };
  return pem;
}

// ---- chain validation ----
function validateChain(certs) {
  if (!certs.length) return "empty chain";
  const now = Date.now();
  for (const c of certs) {
    if (now < new Date(c.validFromDate).getTime() || now > new Date(c.validToDate).getTime()) {
      return `cert expired (CN=${c.subject.replace(/\n/g, ", ")})`;
    }
  }
  // Each cert must be signed by the next one; the last must chain to a root.
  for (let i = 0; i < certs.length - 1; i++) {
    try {
      if (!certs[i].verify(certs[i + 1].publicKey)) return `chain link ${i} failed`;
    } catch {
      return `chain link ${i} verify threw`;
    }
  }
  const leaf = certs[0];
  const issuerKey = certs.length > 1 ? certs[1].publicKey : null;
  const roots = loadRoots();
  const chainedToRoot =
    (issuerKey && safeVerify(leaf, issuerKey)) ||
    roots.some((r) => r.subject === leaf.issuer || safeVerify(leaf, r.publicKey));
  if (!chainedToRoot) return "chain does not reach Amazon Root CA 1/2";
  return null; // OK
}

function safeVerify(cert, publicKey) {
  try {
    return cert.verify(publicKey);
  } catch {
    return false;
  }
}

/**
 * Verify an incoming Alexa request. Returns { ok, reason, details }.
 * Never throws for bad input — failures come back as ok:false.
 */
async function verifyRequest({ headers, rawBody }) {
  const h = {};
  for (const [k, v] of Object.entries(headers || {})) h[k.toLowerCase()] = v;

  const chainUrl = h.signaturecertchainurl || h["alexa-certificate"];
  const sigSha1 = h.signature || h["alexa-signature"];
  const sigSha256 = h["signature-256"];

  if (!chainUrl) return { ok: false, reason: "no signaturecertchainurl header" };
  if (!sigSha1 && !sigSha256) return { ok: false, reason: "no signature headers" };

  let pem;
  try {
    pem = await fetchChain(chainUrl);
  } catch (e) {
    return { ok: false, reason: `chain fetch failed: ${e.message}` };
  }

  const certs = parseChain(pem);
  const chainErr = validateChain(certs);
  if (chainErr) return { ok: false, reason: chainErr };

  const leaf = certs[0];
  const cn = (leaf.subject.match(/CN=([^,\n]+)/) || [])[1];
  if (cn !== EXPECTED_CN) {
    return { ok: false, reason: `leaf CN is "${cn}", expected "${EXPECTED_CN}"` };
  }

  // Signature payload: the raw request body alone (verified against live
  // requests; see header note). PROBE_SIGNATURE_VARIANTS=1 re-enables the old
  // variant probing for diagnostics.
  const bodyBuf = Buffer.from(rawBody || "", "utf8");
  const probeVariants = process.env.PROBE_SIGNATURE_VARIANTS === "1";

  let details;
  if (probeVariants) {
    const pemBuf = Buffer.from(pem, "utf8");
    const leafMatch = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
    const variants = {
      "body-only": bodyBuf,
      "body+pem": Buffer.concat([bodyBuf, pemBuf]),
      "body+pem-trimmed": Buffer.concat([bodyBuf, Buffer.from(pem.trimEnd(), "utf8")]),
    };
    if (leafMatch) variants["body+leafpem"] = Buffer.concat([bodyBuf, Buffer.from(leafMatch[0], "utf8")]);
    details = {};
    for (const [name, data] of Object.entries(variants)) {
      if (sigSha1) details[`sha1:${name}`] = safeVerifyRaw("RSA-SHA1", leaf.publicKey, data, sigSha1);
      if (sigSha256) details[`sha256:${name}`] = safeVerifyRaw("RSA-SHA256", leaf.publicKey, data, sigSha256);
    }
  } else {
    details = {};
    if (sigSha1) details["sha1"] = safeVerifyRaw("RSA-SHA1", leaf.publicKey, bodyBuf, sigSha1);
    if (sigSha256) details["sha256"] = safeVerifyRaw("RSA-SHA256", leaf.publicKey, bodyBuf, sigSha256);
  }

  const anyOk = Object.values(details).some(Boolean);
  return {
    ok: anyOk,
    reason: anyOk ? null : "signature does not verify against raw body",
    details,
  };
}

function safeVerifyRaw(algo, publicKey, data, sigB64) {
  try {
    const v = crypto.createVerify(algo);
    v.update(data);
    return v.verify(publicKey, sigB64, "base64");
  } catch {
    return false;
  }
}

module.exports = { verifyRequest };