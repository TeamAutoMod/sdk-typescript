import { describe, expect, it } from "vitest";
import { verifyWebhook } from "../src/index.ts";

const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"; // gitleaks:allow (Standard Webhooks test vector)
const BODY = '{"test": 2432232314}';
const headers = { "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek", "webhook-timestamp": "1614265330", "webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=" };

describe("verifyWebhook", () => {
  it("accepts the Standard Webhooks reference signature", async () => {
    expect(await verifyWebhook(SECRET, headers, BODY, 1614265330)).toBe(true);
    expect(await verifyWebhook(SECRET, new Headers(headers), BODY, 1614265330)).toBe(true);
  });

  it("rejects a changed body, an old timestamp and a wrong secret", async () => {
    expect(await verifyWebhook(SECRET, headers, `${BODY} `, 1614265330)).toBe(false);
    expect(await verifyWebhook(SECRET, headers, BODY, 1614265330 + 301)).toBe(false);
    expect(await verifyWebhook("whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", headers, BODY, 1614265330)).toBe(false);
  });
});
