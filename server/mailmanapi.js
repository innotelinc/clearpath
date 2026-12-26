/**
 * MailmanAPI print-and-mail integration, an alternative to Lob.
 *
 * Enabled only when MAILMANAPI_KEY is set and LOB_API_KEY is not. The key
 * prefix (mm_test_ / mm_live_) decides the mode. Test letters are free, never
 * print, and still go through every tracking step.
 *
 * Spoken to over plain REST with the key as a bearer token, like Lob: no SDK.
 */
import crypto from "node:crypto";

export const mailmanKey = String(process.env.MAILMANAPI_KEY || "").trim();
export const mailmanBaseUrl = String(process.env.MAILMANAPI_BASE_URL || "https://mailmanapi.com").trim().replace(/\/+$/, "");
export const mailmanWebhookSecret = String(process.env.MAILMANAPI_WEBHOOK_SECRET || "").trim();
/** certified, or certified_err to also get the recipient's signature back as a PDF. */
export const mailmanService = process.env.MAILMANAPI_SERVICE === "certified_err" ? "certified_err" : "certified";
export const mailmanConfigured = mailmanKey.length > 0;
export const mailmanMode = mailmanKey.startsWith("mm_test_") ? "test" : mailmanKey ? "live" : "off";

export class MailmanError extends Error {
  constructor(message, { status = 0, code = "" } = {}) {
    super(message);
    this.name = "MailmanError";
    this.status = status;
    this.code = code;
  }
}

async function request(pathname, { method = "GET", body, headers = {} } = {}) {
  if (!mailmanConfigured) throw new MailmanError("MailmanAPI is not enabled. Set MAILMANAPI_KEY and restart.");
  let response;
  try {
    response = await fetch(`${mailmanBaseUrl}${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${mailmanKey}`,
        ...(body ? { "content-type": "application/json" } : {}),
        ...headers
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000)
    });
  } catch (err) {
    const code = err?.cause?.code || err?.code || "";
    throw new MailmanError(`Could not reach MailmanAPI${code ? ` (${code})` : ""}. Try again, or print the package.`);
  }
  if (response.ok) return response;
  const error = (await response.json().catch(() => null))?.error;
  const detail = [error?.message, error?.fix].filter(Boolean).join(" ");
  throw new MailmanError(`MailmanAPI returned ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`, {
    status: response.status,
    code: error?.code || ""
  });
}

/** The addresses arrive in the shape parseAddress gives Lob. */
const address = (a) => ({
  name: a.name,
  line1: a.address_line1,
  ...(a.address_line2 ? { line2: a.address_line2 } : {}),
  city: a.address_city,
  state: a.address_state,
  zip: a.address_zip
});

/**
 * Create and send one Certified letter.
 *
 * `to` and `from` are parsed address objects; `text` is the exact letter body
 * that was approved. The idempotency key covers the content, so sending the
 * same package twice (a lost answer, a double click) never mails it twice.
 */
export async function createCertifiedLetter({ to, from, text, description, metadata = {} }) {
  const letter = { product: "letter", service: mailmanService, to: address(to), from: address(from), document: { text } };
  const content = crypto.createHash("sha256").update(JSON.stringify(letter)).digest("hex").slice(0, 24);
  const piece = await (
    await request("/v1/mail", {
      method: "POST",
      headers: { "idempotency-key": [metadata.tenant, metadata.package, metadata.dispute, content].filter(Boolean).join(":").replace(/[^\w.:-]/g, "-") },
      body: { ...letter, reference: String(description || "").slice(0, 40), send: true }
    })
  ).json();
  return { id: piece.id, tracking: piece.tracking_number || "", expectedDelivery: "", status: "created" };
}

/** The signed return receipt as a PDF. Only for certified_err, after the "receipt ready" event. */
export async function receiptPdf(id) {
  return Buffer.from(await (await request(`/v1/mail/${encodeURIComponent(id)}/receipt`)).arrayBuffer());
}

/**
 * Webhooks are signed the Standard Webhooks way: HMAC-SHA256 over
 * "<id>.<timestamp>.<raw body>", base64, one or more "v1,…" values.
 */
export function verifyMailmanSignature(rawBody, headers, toleranceSeconds = 300) {
  const id = String(headers["webhook-id"] || "");
  const timestamp = String(headers["webhook-timestamp"] || "");
  if (!mailmanWebhookSecret || !id || !(Math.abs(Date.now() / 1000 - Number(timestamp)) <= toleranceSeconds)) return false;
  const key = Buffer.from(mailmanWebhookSecret.replace(/^whsec_/, ""), "base64");
  const expected = crypto.createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest();
  return String(headers["webhook-signature"] || "")
    .split(" ")
    .some((part) => {
      const given = Buffer.from(part.replace(/^v1,/, ""), "base64");
      return part.startsWith("v1,") && given.length === expected.length && crypto.timingSafeEqual(given, expected);
    });
}

/** What each event means for the package and the letter, in the order a letter goes through them. */
const EVENTS = {
  "mail.printed": [null, "printed"],
  "mail.mailed": ["In transit", "mailed"],
  "mail.in_transit": ["In transit", "in transit"],
  "mail.delivery_attempted": ["In transit", "delivery attempted"],
  "mail.address_problem": ["In transit", "address problem"],
  "mail.refused": ["In transit", "refused"],
  "mail.unclaimed": ["In transit", "unclaimed"],
  "mail.delivered": ["Delivered", "delivered"],
  "mail.receipt_ready": ["Delivered", "receipt ready"],
  "mail.returned": ["Returned", "returned"],
  "mail.failed": [null, "failed"],
  "mail.canceled": [null, "canceled"]
};
const ORDER = ["created", ...Object.values(EVENTS).map(([, status]) => status)];

export function packageStatusForMailmanEvent(type) {
  const [packageStatus, dispatchStatus] = EVENTS[type] || [null, null];
  return { packageStatus, dispatchStatus };
}

/** Events can arrive out of order: a late "in transit" never replaces "delivered". */
export const isLaterStatus = (next, current) => ORDER.indexOf(next) > ORDER.indexOf(current);
