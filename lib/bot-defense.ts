/**
 * Server-side bot defenses for the lead form.
 *
 * ── Why this exists ──
 * /api/lead used to accept the literal string "BYPASS_FOR_INTERNAL_TEST" as a
 * valid Turnstile token. InlineCapture.tsx sent exactly that on every
 * submission, across six page types, so the site's highest-volume capture
 * point had NO bot protection at all and anyone who read the JS bundle could
 * post to the endpoint freely.
 *
 * Removing the bypass alone would have 403'd that form instead of fixing it,
 * so these checks replace it. They need no third-party account, which means
 * they cannot be silently disabled by a setting on someone else's dashboard.
 * They run on EVERY submission, including ones that also pass Turnstile —
 * defense in depth, not a replacement.
 *
 * Ported from parrishagent.com, which had its own version of this problem.
 *
 * ── What this does and does not stop ──
 * Stops: headless form-fillers, naive scripted POSTs, link-spam blasts, and
 * someone hammering the endpoint. That is the overwhelming majority of what
 * actually hits a real estate lead form.
 * Does not stop: a human-operated or well-written targeted bot. Turnstile is
 * better at that, which is why it stays enforced whenever it is working.
 */

/** Result of running the checks. `ok: false` means drop the submission. */
export interface BotCheckResult {
  ok: boolean;
  /** Short machine-readable reason, for logs. Never shown to the submitter. */
  reason?: string;
}

/* -------------------------------------------------------------------------- */
/*  1. Honeypot                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Name of the hidden field rendered in the form.
 *
 * Deliberately plausible. Bots fill inputs by guessing at the name attribute,
 * and "company" is one they almost always fill. A real person never sees it,
 * so any value at all means the submission was not typed by a human.
 */
export const HONEYPOT_FIELD = "company";

function checkHoneypot(body: Record<string, unknown>): BotCheckResult {
  const value = body[HONEYPOT_FIELD];
  if (typeof value === "string" && value.trim() !== "") {
    return { ok: false, reason: "honeypot-filled" };
  }
  return { ok: true };
}

/* -------------------------------------------------------------------------- */
/*  2. Submission timing                                                       */
/* -------------------------------------------------------------------------- */

/** Nobody reads a form, types a name, email, phone and message in 3 seconds. */
const MIN_FILL_MS = 3_000;

/** A form left open longer than this is almost certainly a replayed payload. */
const MAX_FILL_MS = 6 * 60 * 60 * 1000;

/**
 * The client stamps when the form mounted and sends it back.
 *
 * This value is NOT signed, so a determined bot can forge it. That is an
 * accepted limit: forging it requires actually reading our form markup, which
 * already filters out the generic spam tooling this is aimed at. Signing it
 * would need another secret to manage, and the honeypot plus rate limit cover
 * the same ground.
 */
function checkTiming(body: Record<string, unknown>): BotCheckResult {
  const rendered = Number(body.renderedAt);

  // Missing or unparseable: let it through rather than block a real person
  // whose browser did something unexpected. The other checks still apply.
  if (!Number.isFinite(rendered) || rendered <= 0) return { ok: true };

  const elapsed = Date.now() - rendered;

  if (elapsed < 0) return { ok: false, reason: "timestamp-in-future" };
  if (elapsed < MIN_FILL_MS) return { ok: false, reason: "submitted-too-fast" };
  if (elapsed > MAX_FILL_MS) return { ok: false, reason: "form-too-stale" };

  return { ok: true };
}

/* -------------------------------------------------------------------------- */
/*  3. Rate limiting                                                           */
/* -------------------------------------------------------------------------- */

/**
 * In-memory, per serverless instance. Same tradeoff as the listing cache:
 * it does not see across instances, so a distributed flood gets more through
 * than a single-source one. It still flattens the common case, which is one
 * script hammering the endpoint from one address.
 */
const submissions = new Map<string, number[]>();

const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 3;

function checkRateLimit(ip: string): BotCheckResult {
  const now = Date.now();
  const recent = (submissions.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);

  if (recent.length >= RATE_MAX) {
    submissions.set(ip, recent);
    return { ok: false, reason: "rate-limited" };
  }

  recent.push(now);
  submissions.set(ip, recent);

  // Keep the map from growing without bound on a long-lived instance.
  if (submissions.size > 2_000) {
    submissions.forEach((times, key) => {
      if (times.every((t) => now - t >= RATE_WINDOW_MS)) submissions.delete(key);
    });
  }

  return { ok: true };
}

/* -------------------------------------------------------------------------- */
/*  4. Content heuristics                                                      */
/* -------------------------------------------------------------------------- */

/** Hoisted so they are compiled once, not per request. */
const URL_PATTERN = /https?:\/\/|www\.|\[url[=\]]|<a\s+href/i;
const CYRILLIC_PATTERN = /[Ѐ-ӿ]/;

/**
 * Terms that essentially never appear in a genuine Parrish real estate
 * enquiry but are the bread and butter of contact-form spam.
 */
const SPAM_TERMS = [
  "seo service", "backlink", "crypto", "bitcoin", "forex", "casino",
  "viagra", "cialis", "porn", "escort", "loan offer", "work from home",
  "increase your traffic", "rank your website", "guest post",
];

function checkContent(body: Record<string, unknown>): BotCheckResult {
  const message = typeof body.message === "string" ? body.message : "";
  const name = typeof body.name === "string" ? body.name : "";
  const haystack = `${name} ${message}`.toLowerCase();

  // A link in the message. Real buyers send an address or an MLS number;
  // they do not send URLs. This is the single highest-signal check here.
  if (URL_PATTERN.test(message)) return { ok: false, reason: "contains-url" };

  if (SPAM_TERMS.some((term) => haystack.includes(term))) {
    return { ok: false, reason: "spam-term" };
  }

  // Cyrillic in a form serving one Florida zip code.
  if (CYRILLIC_PATTERN.test(haystack)) return { ok: false, reason: "unexpected-script" };

  // A "name" that is actually a paragraph.
  if (name.length > 80) return { ok: false, reason: "name-too-long" };

  return { ok: true };
}

/* -------------------------------------------------------------------------- */
/*  Public entry point                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Run every check. Returns the FIRST failure so the log says exactly which
 * signal fired, rather than a generic "looked like a bot".
 */
export function runBotChecks(
  body: Record<string, unknown>,
  ip: string
): BotCheckResult {
  for (const check of [
    () => checkHoneypot(body),
    () => checkContent(body),
    () => checkTiming(body),
    () => checkRateLimit(ip),
  ]) {
    const result = check();
    if (!result.ok) return result;
  }
  return { ok: true };
}

/**
 * Best-effort client IP.
 *
 * On Vercel, x-forwarded-for is set by the platform and the first entry is
 * the real client. It is spoofable in general, which is why rate limiting is
 * the last line here and not the only one.
 */
export function clientIp(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return headers.get("x-real-ip") || "unknown";
}
