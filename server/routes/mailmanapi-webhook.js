/**
 * MailmanAPI delivery webhooks.
 *
 * Mounted next to Lob's, before session handling and CSRF. Unsigned events are
 * refused: without MAILMANAPI_WEBHOOK_SECRET nothing is accepted.
 */
import { Router } from "express";
import { audit, db } from "../db.js";
import { isLaterStatus, packageStatusForMailmanEvent, verifyMailmanSignature } from "../mailmanapi.js";

const router = Router();

router.post("/mailmanapi", (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : String(req.body || "");
  if (!verifyMailmanSignature(raw, req.headers)) return res.status(401).json({ ok: false, error: "invalid signature" });

  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return res.status(400).json({ ok: false, error: "invalid json" });
  }

  const letterId = String(event?.data?.id || "");
  const dispatch = db
    .prepare("SELECT * FROM mail_dispatches WHERE provider = 'mailmanapi' AND provider_letter_id = ?")
    .get(letterId);
  // A test event, or a letter created outside Clearpath: accept and ignore.
  if (!dispatch) return res.status(200).json({ ok: true, ignored: "unknown letter" });
  if (db.prepare("SELECT 1 FROM package_events WHERE provider = 'mailmanapi' AND provider_event_id = ?").get(String(event.id))) {
    return res.status(200).json({ ok: true, ignored: "already handled" });
  }

  const type = String(event.type || "");
  const tracking = event.data.tracking_number || null;
  const { packageStatus, dispatchStatus } = packageStatusForMailmanEvent(type);
  const pkg = db.prepare("SELECT * FROM packages WHERE id = ?").get(dispatch.package_id);

  db.prepare(
    "INSERT INTO package_events (tenant_id, package_id, provider, provider_event_id, event, detail, occurred_at) VALUES (?, ?, 'mailmanapi', ?, ?, ?, ?)"
  ).run(dispatch.tenant_id, dispatch.package_id, String(event.id), type, dispatchStatus || "", String(event.timestamp || new Date().toISOString()));

  if (tracking && !dispatch.tracking) db.prepare("UPDATE mail_dispatches SET tracking = ? WHERE id = ?").run(tracking, dispatch.id);
  if (tracking && pkg && !pkg.tracking) db.prepare("UPDATE packages SET tracking = ? WHERE id = ?").run(tracking, pkg.id);
  if (dispatchStatus && isLaterStatus(dispatchStatus, dispatch.status)) {
    db.prepare("UPDATE mail_dispatches SET status = ?, updated_at = ? WHERE id = ?").run(dispatchStatus, new Date().toISOString(), dispatch.id);
  }

  // Never walk a package backwards (a late "in transit" after "delivered").
  const rank = { Ready: 0, "In transit": 1, Delivered: 2, Returned: 3 };
  if (packageStatus && pkg && rank[packageStatus] > (rank[pkg.status] ?? 0)) {
    db.prepare("UPDATE packages SET status = ? WHERE id = ?").run(packageStatus, pkg.id);
    if (packageStatus !== "In transit") {
      audit(
        dispatch.tenant_id,
        "MailmanAPI webhook",
        packageStatus === "Delivered" ? "Package delivered" : "Package returned to sender",
        `${pkg.ref} · ${type}`
      );
    }
  }

  res.status(200).json({ ok: true });
});

export default router;
