/**
 * POST /api/lead — TBRelo lead capture.
 *
 * Four things were wrong here and all of them lost leads or let bots in:
 *
 * 1. A hardcoded Turnstile bypass. `token === "BYPASS_FOR_INTERNAL_TEST"`
 *    returned true before any verification, and InlineCapture.tsx sent that
 *    exact string on every submission across six page types. It was a
 *    password published in the JS bundle that disabled bot protection.
 * 2. The Follow Up Boss push sent a `notes` array to /v1/people, which FUB
 *    rejects outright with 400 "Invalid fields in the request body: notes."
 *    Every lead failed to reach the CRM.
 * 3. That same push never checked the response, so #2 failed in total
 *    silence, forever.
 * 4. The alert email interpolated lead input straight into HTML, so anything
 *    a submitter typed rendered as markup in Barrett's inbox.
 */

import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { runBotChecks, clientIp } from "@/lib/bot-defense";

const leadSchema = z.object({
  name: z.string().min(2).max(100),
  email: z.string().email(),
  phone: z.string().regex(/^[\d\s()+-]{7,20}$/).optional().or(z.literal("")),
  message: z.string().min(3).max(2000),
  timeline: z.string().optional(),
  /*
   * Optional on purpose. InlineCapture has no Turnstile widget, and when the
   * widget fails to render on the main form there is no token to send. The
   * route verifies a token whenever one IS present, and the server-side bot
   * checks run either way.
   */
  turnstileToken: z.string().optional().or(z.literal("")),
});

function getSupabase() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

/**
 * Verify a Turnstile token. No bypass string, no exceptions.
 *
 * Returns false when the secret is not configured, because an unverifiable
 * token must not count as a verified one.
 */
async function verifyTurnstile(token: string): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) {
    console.error("[lead] TURNSTILE_SECRET_KEY is not set");
    return false;
  }

  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token }),
    });
    const data = await res.json();
    if (!data.success) {
      console.warn("[lead] turnstile rejected:", data["error-codes"]);
    }
    return data.success === true;
  } catch (err) {
    console.error("[lead] turnstile verify threw:", err);
    return false;
  }
}

/** Escape text before it goes anywhere near an HTML email body. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface Lead {
  name: string;
  email: string;
  phone?: string;
  message: string;
  timeline?: string;
}

/**
 * Push the lead to Follow Up Boss.
 *
 * Uses /v1/events, not /v1/people. The events endpoint creates or merges the
 * person, attaches the inquiry message, and triggers FUB's lead routing and
 * action plans. A bare person record does none of that, and the version of
 * this that posted to /v1/people was being rejected outright anyway.
 */
async function pushToFUB(lead: Lead): Promise<void> {
  const apiKey = process.env.FUB_API_KEY;
  if (!apiKey) {
    console.error("[lead] FUB_API_KEY not set, lead NOT forwarded to FUB");
    return;
  }

  const [firstName, ...lastParts] = lead.name.trim().split(/\s+/);

  const payload = {
    source: "tbrelo.com",
    type: "Registration",
    message: [
      lead.message,
      lead.timeline && `Timeline: ${lead.timeline}`,
    ]
      .filter(Boolean)
      .join("\n"),
    person: {
      firstName,
      lastName: lastParts.join(" ") || "",
      emails: [{ value: lead.email }],
      ...(lead.phone ? { phones: [{ value: lead.phone }] } : {}),
      tags: ["tbrelo", "relocation"],
      source: "tbrelo.com",
    },
  };

  const res = await fetch("https://api.followupboss.com/v1/events", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${Buffer.from(`${apiKey}:`).toString("base64")}`,
      "X-System": process.env.FUB_X_SYSTEM || "BarrettHenryRE",
      "X-System-Key": process.env.FUB_X_SYSTEM_KEY || "",
    },
    body: JSON.stringify(payload),
  });

  // Check the response and log the BODY. The previous version awaited nothing
  // and inspected nothing, which is why a 400 on every single lead went
  // unnoticed indefinitely.
  if (!res.ok) {
    const body = await res.text();
    console.error("[lead] FUB event POST failed:", res.status, body);
    throw new Error(`FUB ${res.status}`);
  }
}

async function sendAlertEmail(lead: Lead): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return;

  // Every interpolated value is escaped. Previously a submitter could put
  // markup or a link in any field and it rendered in Barrett's inbox.
  const name = escapeHtml(lead.name);
  const email = escapeHtml(lead.email);
  const phone = escapeHtml(lead.phone || "Not provided");
  const timeline = escapeHtml(lead.timeline || "Not specified");
  const message = escapeHtml(lead.message);

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      from: "TBRelo.com <leads@tbrelo.com>",
      to: "barrett@nowtb.com",
      replyTo: lead.email,
      subject: `New Relo Lead: ${lead.name}`,
      html: `<h2>New Lead from TBRelo.com</h2>
<table style="border-collapse:collapse;font-family:sans-serif;">
  <tr><td style="padding:4px 12px;font-weight:bold;">Name</td><td>${name}</td></tr>
  <tr><td style="padding:4px 12px;font-weight:bold;">Email</td><td><a href="mailto:${email}">${email}</a></td></tr>
  <tr><td style="padding:4px 12px;font-weight:bold;">Phone</td><td>${phone}</td></tr>
  <tr><td style="padding:4px 12px;font-weight:bold;">Timeline</td><td>${timeline}</td></tr>
  <tr><td style="padding:4px 12px;font-weight:bold;">Message</td><td>${message}</td></tr>
</table>`,
    }),
  });

  if (!res.ok) {
    console.error("[lead] Resend failed:", res.status, await res.text());
    throw new Error(`Resend ${res.status}`);
  }
}

async function sendSMS(lead: Lead): Promise<void> {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!accountSid || !authToken || accountSid === "skip") return;

  const res = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        To: "+18137337907",
        From: process.env.TWILIO_FROM_NUMBER || "",
        Body: `TBRelo Lead: ${lead.name}\nEmail: ${lead.email}\nPhone: ${lead.phone || "N/A"}\ntbrelo.com`,
      }),
    }
  );

  if (!res.ok) {
    console.error("[lead] Twilio failed:", res.status, await res.text());
    throw new Error(`Twilio ${res.status}`);
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();

    /* ---- 1. Server-side bot checks, no external dependency ---- */
    const ip = clientIp(request.headers);
    const botCheck = runBotChecks(body, ip);
    if (!botCheck.ok) {
      console.warn(`[lead] rejected: ${botCheck.reason} (ip ${ip})`);
      return NextResponse.json(
        { error: "We could not process that submission. Please try again." },
        { status: 400 }
      );
    }

    /* ---- 2. Turnstile, verified whenever a token is actually present ---- */
    const token = typeof body.turnstileToken === "string" ? body.turnstileToken.trim() : "";
    if (token) {
      if (!(await verifyTurnstile(token))) {
        console.warn(`[lead] rejected: turnstile-invalid (ip ${ip})`);
        return NextResponse.json({ error: "Bot verification failed" }, { status: 403 });
      }
    }

    /* ---- 3. Validate ---- */
    const parsed = leadSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid form data", details: parsed.error.flatten() },
        { status: 400 }
      );
    }
    const lead = parsed.data;

    /* ---- 4. Supabase insert, the one step that must succeed ---- */
    /*
     * This insert had NEVER succeeded. It wrote to `message`, `intent` and
     * `neighborhood`, none of which exist on this project's leads table, so
     * PostgREST rejected every row and the route returned 500. Confirmed
     * against the database: zero rows with source 'tbrelo' have ever existed.
     *
     * Note this site points at a DIFFERENT Supabase project than
     * parrishagent.com, with a different leads schema. The real columns here
     * are: source, name, email, phone, property_address, city, state,
     * situation, notes, fub_id, status. Everything the form collects beyond
     * name/email/phone goes into `notes`.
     *
     * `phone` is NOT NULL, so send an empty string rather than null;
     * InlineCapture always submits a blank phone.
     */
    const { error: dbError } = await getSupabase().from("leads").insert({
      source: "tbrelo",
      name: lead.name,
      email: lead.email,
      phone: lead.phone || "",
      state: "FL",
      situation: "relocation",
      notes: [
        lead.message,
        lead.timeline && `Timeline: ${lead.timeline}`,
      ]
        .filter(Boolean)
        .join("\n"),
      created_at: new Date().toISOString(),
    });

    if (dbError) {
      console.error("[lead] Supabase insert failed:", dbError);
      return NextResponse.json({ error: "Failed to save lead" }, { status: 500 });
    }

    /* ---- 5. Notifications ---- */
    /*
     * allSettled never rejects, so the old `.catch(console.error)` chained
     * here was dead code and every notification failure was discarded
     * silently. Inspect the results and log which one broke.
     */
    const results = await Promise.allSettled([
      pushToFUB(lead),
      sendAlertEmail(lead),
      sendSMS(lead),
    ]);

    const labels = ["FUB", "email", "SMS"];
    results.forEach((result, i) => {
      if (result.status === "rejected") {
        console.error(`[lead] ${labels[i]} notification failed:`, result.reason);
      }
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[lead] unexpected error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
