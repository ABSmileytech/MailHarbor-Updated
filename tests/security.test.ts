import test from "node:test";
import assert from "node:assert/strict";
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  verifyPassword,
} from "../src/server/security/crypto.ts";
import {
  isPrivateOrReservedIp,
  SsrfProtectionError,
  validateMailServerHost,
} from "../src/server/security/ssrf.ts";

test("scrypt password hashing and constant-time verification", async () => {
  const hash = await hashPassword("StrongPass2026");
  assert.ok(hash.startsWith("scrypt$"));
  assert.equal(await verifyPassword("StrongPass2026", hash), true);
  assert.equal(await verifyPassword("WrongPassword1", hash), false);
});

test("AES-256-GCM mailbox credential encryption roundtrip and tamper detection", () => {
  const secret = "s3cr3t-imap-app-password!";
  const encrypted = encryptSecret(secret);
  assert.notEqual(encrypted.ciphertext, secret);
  assert.equal(decryptSecret(encrypted), secret);

  // Tamper with auth tag — decryption must throw
  const tampered = {
    ...encrypted,
    authTag: Buffer.from("0000000000000000").toString("base64"),
  };
  assert.throws(() => decryptSecret(tampered));
});

test("SSRF protection blocks loopback, private, link-local, metadata, and IPv6-mapped addresses", () => {
  const blockedIps = [
    "127.0.0.1",
    "127.255.255.1",
    "10.0.0.5",
    "172.16.0.10",
    "172.31.255.254",
    "192.168.1.1",
    "169.254.169.254",
    "0.0.0.0",
    "100.64.0.1",
    "::1",
    "::",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
  ];
  for (const ip of blockedIps) {
    assert.equal(isPrivateOrReservedIp(ip), true, `Expected ${ip} to be blocked`);
  }

  const publicIps = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"];
  for (const ip of publicIps) {
    assert.equal(isPrivateOrReservedIp(ip), false, `Expected ${ip} to be allowed`);
  }
});

test("validateMailServerHost blocks localhost, metadata hostnames, and invalid schemes", async () => {
  const badHosts = [
    "localhost",
    "sub.localhost",
    "metadata.google.internal",
    "169.254.169.254",
    "127.0.0.1",
    "10.1.2.3",
    "http://mail.example.com",
    "mail.example.com/path",
  ];
  for (const host of badHosts) {
    await assert.rejects(
      () => validateMailServerHost(host, 993, { allowPrivate: false }),
      SsrfProtectionError,
      `Expected ${host} to be rejected`
    );
  }
});
