import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const PORT = Number(process.env.TEST_MAILMAN_PORT || 3922);
const API_PORT = Number(process.env.TEST_MAILMAN_MOCK_PORT || 20132);
const BASE = `http://127.0.0.1:${PORT}`;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "clearpath-mailman-test-"));
const dbPath = path.join(dataDir, "test.db");
const WEBHOOK_SECRET = `whsec_${Buffer.from("a test secret of 24 bytes").toString("base64")}`;

let child;
let db;
let mock;
const apiRequests = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, label) {
  for (let i = 0; i < 120; i += 1) {
    try {
      if (await check()) return;
    } catch {
      /* not ready */
    }
    await sleep(100);
  }
  throw new Error(`${label} did not become ready`);
}

function readCookies(res, jar) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const line of raw) {
    const pair = line.split(";")[0];
    const at = pair.indexOf("=");
    if (at > 0) jar.set(pair.slice(0, at), pair.slice(at + 1));
  }
}

async function request(pathname, { method = "GET", form, jar, json, headers = {} } = {}) {
  const allHeaders = { ...headers };
  if (jar) allHeaders.cookie = Array.from(jar, ([k, v]) => `${k}=${v}`).join("; ");
  let body;
  if (form) {
    allHeaders["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form).toString();
  } else if (json !== undefined) {
    allHeaders["content-type"] = "application/json";
    body = typeof json === "string" ? json : JSON.stringify(json);
  }
  const res = await fetch(`${BASE}${pathname}`, { method, headers: allHeaders, body, redirect: "manual" });
  if (jar) readCookies(res, jar);
  return { status: res.status, location: res.headers.get("location"), body: await res.text() };
}

async function agencySignIn() {
  const jar = new Map();
  const page = await request("/login", { jar });
  assert.equal(page.status, 200);
  const [, email, password] = page.body.match(/<code>(dana@\S+) · (\S+)<\/code>/); // the demo sign-in it shows
  const res = await request("/login", {
    method: "POST",
    jar,
    form: { _csrf: jar.get("cp_csrf"), email, password, next: "/app" }
  });
  assert.equal(res.status, 303);
  return jar;
}

before(async () => {
  mock = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if (req.url.endsWith("/receipt")) {
        res.writeHead(200, { "content-type": "application/pdf" });
        return res.end("%PDF-1.4 receipt");
      }
      apiRequests.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
      // The second letter of a package is refused, the way the API refuses.
      if (apiRequests.length === 2) {
        res.writeHead(422, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { code: "address_undeliverable", message: "USPS can't deliver there.", fix: "Check the address." } }));
      }
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: `mp_test_${apiRequests.length}`, state: "approved", tracking_number: null }));
    });
  });
  await new Promise((resolve) => mock.listen(API_PORT, "127.0.0.1", resolve));

  child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server/index.js"], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR: dataDir,
      DB_PATH: dbPath,
      SEED_DEMO: "1",
      COOKIE_SECURE: "0",
      NODE_ENV: "test",
      LOB_API_KEY: "",
      MAILMANAPI_KEY: "mm_test_key",
      MAILMANAPI_BASE_URL: API_BASE,
      MAILMANAPI_WEBHOOK_SECRET: WEBHOOK_SECRET,
      MAILMANAPI_SERVICE: "certified_err",
      OMNIROUTE_API_KEY: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stderr.on("data", (chunk) => process.stderr.write(chunk));
  await waitFor(async () => (await fetch(`${BASE}/healthz`)).ok, "server");
  db = new DatabaseSync(dbPath);
});

after(async () => {
  try {
    db?.close();
  } catch {
    /* already closed */
  }
  if (child) {
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
  }
  if (mock) await new Promise((resolve) => mock.close(resolve));
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
      return;
    } catch {
      await sleep(200);
    }
  }
});

const signed = (event, secret = WEBHOOK_SECRET, id = event.id) => {
  const raw = JSON.stringify(event);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(secret.replace("whsec_", ""), "base64");
  const signature = crypto.createHmac("sha256", key).update(`${id}.${timestamp}.${raw}`).digest("base64");
  return request("/webhooks/mailmanapi", {
    method: "POST",
    json: raw,
    headers: { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}` }
  });
};
const event = (id, type, letter, tracking = "9407 1118 9956 0000 0001 23") => ({
  id,
  type,
  timestamp: new Date().toISOString(),
  mode: "test",
  data: { id: letter, state: "mailed", tracking_number: tracking }
});

test("a ready package is printed and posted through MailmanAPI", async () => {
  const jar = await agencySignIn();
  assert.equal((await request("/app/pipeline/run", { method: "POST", jar, form: { _csrf: jar.get("cp_csrf") } })).status, 303);
  assert.equal((await request("/app/pipeline/approve", { method: "POST", jar, form: { _csrf: jar.get("cp_csrf") } })).status, 303);
  const pkg = db
    .prepare(
      `SELECT p.*, (SELECT COUNT(*) FROM package_items pi WHERE pi.package_id = p.id) AS items
       FROM packages p WHERE p.status = 'Ready' AND items > 0 ORDER BY p.id LIMIT 1`
    )
    .get();
  assert.ok(pkg, "a ready package with letters exists");
  assert.match((await request(`/app/mailroom/${pkg.id}`, { jar })).body, /Send via MailmanAPI \(test\)/);

  const sent = await request(`/app/mailroom/${pkg.id}/send`, { method: "POST", jar, form: { _csrf: jar.get("cp_csrf") } });
  assert.match(decodeURIComponent(sent.location), /handed to MailmanAPI/);
  if (pkg.items > 1) assert.match(decodeURIComponent(sent.location), /USPS can't deliver there\. Check the address\./);

  const [first] = apiRequests;
  assert.equal(first.url, "/v1/mail");
  assert.equal(first.headers.authorization, "Bearer mm_test_key");
  assert.match(first.headers["idempotency-key"], /^[\w.:-]{20,255}$/);
  assert.equal(first.body.service, "certified_err");
  assert.equal(first.body.send, true);
  assert.ok(first.body.to.city && first.body.to.state && first.body.to.zip && first.body.from.line1);
  assert.match(first.body.document.text, /dispute/i);
  assert.ok(first.body.reference.length <= 40);

  const dispatches = db.prepare("SELECT * FROM mail_dispatches WHERE package_id = ?").all(pkg.id);
  assert.equal(dispatches[0].provider, "mailmanapi");
  assert.equal(dispatches[0].provider_letter_id, "mp_test_1");
  assert.equal(db.prepare("SELECT status FROM packages WHERE id = ?").get(pkg.id).status, "In transit");
  assert.match((await request(`/app/mailroom/${pkg.id}`, { jar })).body, /Handed to MailmanAPI/);
});

test("signed events bring the tracking number, the delivery and the signed receipt", async () => {
  const dispatch = db.prepare("SELECT * FROM mail_dispatches WHERE provider_letter_id = 'mp_test_1'").get();
  const row = () => db.prepare("SELECT * FROM mail_dispatches WHERE id = ?").get(dispatch.id);
  const pkg = () => db.prepare("SELECT * FROM packages WHERE id = ?").get(dispatch.package_id);

  assert.equal((await signed(event("evt_1", "mail.mailed", "mp_test_1"))).status, 200);
  assert.equal(row().tracking, "9407 1118 9956 0000 0001 23");
  assert.equal(pkg().tracking, "9407 1118 9956 0000 0001 23");

  await signed(event("evt_2", "mail.delivered", "mp_test_1"));
  await signed(event("evt_3", "mail.in_transit", "mp_test_1")); // late
  await signed(event("evt_2", "mail.delivered", "mp_test_1")); // repeated
  assert.equal(row().status, "delivered");
  assert.equal(pkg().status, "Delivered");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM package_events WHERE provider_event_id = 'evt_2'").get().n, 1);

  await signed(event("evt_4", "mail.receipt_ready", "mp_test_1"));
  const jar = await agencySignIn();
  assert.match((await request(`/app/mailroom/${dispatch.package_id}`, { jar })).body, /Signed receipt/);
  const receipt = await request(`/app/mailroom/${dispatch.package_id}/receipt/${dispatch.id}`, { jar });
  assert.equal(receipt.status, 200);
  assert.match(receipt.body, /^%PDF/);
});

test("an event with a bad signature is refused", async () => {
  const other = `whsec_${Buffer.from("somebody else's secret!!").toString("base64")}`;
  assert.equal((await signed(event("evt_bad", "mail.returned", "mp_test_1"), other)).status, 401);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM package_events WHERE provider_event_id = 'evt_bad'").get().n, 0);
});
