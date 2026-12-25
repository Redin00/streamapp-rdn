import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { getClientIp, inspectRequestWithWaf, resetWafState } from "../src/lib/waf.ts";

function makeRequest(url, { method = "GET", headers = {}, body, socketIp } = {}) {
  const init = { method, headers };
  if (body !== undefined) init.body = body;
  const req = new Request(url, init);
  if (socketIp) {
    Object.defineProperty(req, "runtime", {
      value: { node: { req: { socket: { remoteAddress: socketIp } } } },
      configurable: true,
    });
  }
  return req;
}

const origEnv = {
  WAF_TRUST_PROXY: process.env.WAF_TRUST_PROXY,
  SC_TRUST_PROXY: process.env.SC_TRUST_PROXY,
  WAF_BAN_THRESHOLD: process.env.WAF_BAN_THRESHOLD,
  WAF_AUTH_RATE_LIMIT_MAX: process.env.WAF_AUTH_RATE_LIMIT_MAX,
  WAF_RATE_LIMIT_MAX: process.env.WAF_RATE_LIMIT_MAX,
};

beforeEach(() => {
  resetWafState();
  process.env.WAF_TRUST_PROXY = "0";
  process.env.SC_TRUST_PROXY = "0";
  process.env.WAF_BAN_THRESHOLD = "5";
  process.env.WAF_AUTH_RATE_LIMIT_MAX = "3";
  process.env.WAF_RATE_LIMIT_MAX = "100";
});

afterEach(() => {
  resetWafState();
  for (const [k, v] of Object.entries(origEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test("ignores spoofed proxy headers when WAF_TRUST_PROXY=0 and isolates socket IPs", async () => {
  const reqA = makeRequest("https://app.example/.env", {
    socketIp: "::ffff:198.51.100.10",
    headers: {
      "x-real-ip": "8.8.8.8",
      "cf-connecting-ip": "9.9.9.9",
      "x-forwarded-for": "1.1.1.1",
    },
  });
  assert.equal(getClientIp(reqA), "198.51.100.10");

  for (let i = 0; i < 5; i++) {
    const blocked = await inspectRequestWithWaf(
      makeRequest("https://app.example/.env", {
        socketIp: "198.51.100.10",
        headers: { "x-real-ip": `1.2.3.${i}` },
      }),
    );
    assert.equal(blocked?.status, 403);
  }

  // Offender IP is banned
  const banned = await inspectRequestWithWaf(
    makeRequest("https://app.example/", { socketIp: "198.51.100.10" }),
  );
  assert.equal(banned?.status, 403);
  assert.equal(banned?.headers.get("x-waf-block"), "ip-banned");

  // Another socket IP is NOT banned
  const innocent = await inspectRequestWithWaf(
    makeRequest("https://app.example/", { socketIp: "198.51.100.20" }),
  );
  assert.equal(innocent, null);
});

test("picks rightmost global IP from X-Forwarded-For when WAF_TRUST_PROXY=1", () => {
  process.env.WAF_TRUST_PROXY = "1";
  const req = makeRequest("https://app.example/", {
    socketIp: "10.0.0.1",
    headers: {
      "x-forwarded-for": "1.1.1.1, 203.0.113.9, 10.0.0.2",
    },
  });
  assert.equal(getClientIp(req), "203.0.113.9");
});

test("closes base64 image body-scan bypass while allowing valid uploads", async () => {
  const validUpload = makeRequest("https://app.example/_server/fn", {
    method: "POST",
    socketIp: "203.0.113.5",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      data: { picture: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA" },
    }),
  });
  assert.equal(await inspectRequestWithWaf(validUpload), null);

  const sneakyXss = makeRequest("https://app.example/_server/fn", {
    method: "POST",
    socketIp: "203.0.113.5",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      data: {
        picture: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA",
        name: "<script>alert(1)</script>",
      },
    }),
  });
  const res1 = await inspectRequestWithWaf(sneakyXss);
  assert.equal(res1?.status, 403);
  assert.equal(res1?.headers.get("x-waf-block"), "xss");

  const malformedDataUrl = makeRequest("https://app.example/_server/fn", {
    method: "POST",
    socketIp: "203.0.113.5",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      data: { picture: "data:image/png;base64,<script>alert(1)</script>" },
    }),
  });
  const res2 = await inspectRequestWithWaf(malformedDataUrl);
  assert.equal(res2?.status, 403);
  assert.equal(res2?.headers.get("x-waf-block"), "xss");
});

test("blocks extended XSS events without false positives on benign params", async () => {
  const blocked = await inspectRequestWithWaf(
    makeRequest("https://app.example/search?q=<details%20ontoggle=alert(1)>", {
      socketIp: "203.0.113.6",
    }),
  );
  assert.equal(blocked?.status, 403);
  assert.equal(blocked?.headers.get("x-waf-block"), "xss");

  const allowed = await inspectRequestWithWaf(
    makeRequest("https://app.example/search?one=1&q=Once%20Upon%20a%20Time", {
      socketIp: "203.0.113.6",
    }),
  );
  assert.equal(allowed, null);
});

test("applies auth rate limit to /_server POST requests from /login referer", async () => {
  for (let i = 0; i < 3; i++) {
    const res = await inspectRequestWithWaf(
      makeRequest("https://app.example/_server/login", {
        method: "POST",
        socketIp: "203.0.113.7",
        headers: {
          "content-type": "application/json",
          referer: "https://app.example/login",
        },
        body: JSON.stringify({ name: "admin", password: "wrong" }),
      }),
    );
    assert.equal(res, null);
  }

  const limited = await inspectRequestWithWaf(
    makeRequest("https://app.example/_server/login", {
      method: "POST",
      socketIp: "203.0.113.7",
      headers: {
        "content-type": "application/json",
        referer: "https://app.example/login",
      },
      body: JSON.stringify({ name: "admin", password: "wrong" }),
    }),
  );
  assert.equal(limited?.status, 429);
  assert.equal(limited?.headers.get("x-waf-block"), "auth-rate-limit");
});
