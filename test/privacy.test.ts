import test from "node:test";
import assert from "node:assert/strict";
import { maskProxyUrl, redactSecrets } from "../src/privacy.js";

test("redactSecrets scrubs proxy credentials, Google cookies, and tokens", () => {
  assert.equal(
    redactSecrets("Proxy failed http://alice:supersecret@proxy.example.com:8080"),
    "Proxy failed http://***:***@proxy.example.com:8080"
  );
  assert.equal(
    redactSecrets("cookie OSID=abcdef123456; LSID=xyz987654; __Secure-1PSIDTS=tok123"),
    "cookie OSID=***; LSID=***; __Secure-1PSIDTS=***"
  );
  assert.equal(
    redactSecrets("Authorization: Bearer my-secret-token-123456"),
    "Authorization: Bearer ***"
  );
  assert.equal(
    redactSecrets("token " + "ghp_" + "a".repeat(30)),
    "token ***"
  );
});

test("maskProxyUrl hides user:pass while preserving host:port", () => {
  assert.equal(maskProxyUrl("http://user:pass@1.2.3.4:8888"), "http://***:***@1.2.3.4:8888");
  assert.equal(maskProxyUrl(null), null);
  assert.equal(maskProxyUrl(undefined), null);
});
