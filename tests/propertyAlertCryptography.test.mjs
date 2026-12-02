import assert from 'node:assert/strict';
import test from 'node:test';
import {webcrypto} from 'node:crypto';

import {createPropertyAlertCryptography} from '../src/propertyAlertCryptography.mjs';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

test('encrypts destinations with fresh AES-GCM nonces and hashes deterministically', async () => {
  const cryptography = await createPropertyAlertCryptography({
    encryptionKeyBase64: Buffer.alloc(32, 7).toString('base64'),
    lookupPepper: 'test-only-lookup-pepper-that-is-long-enough',
  });
  const first = await cryptography.encrypt('buyer@example.com');
  const second = await cryptography.encrypt('buyer@example.com');
  assert.notEqual(first, second);
  assert.equal(await cryptography.decrypt(first), 'buyer@example.com');
  assert.equal(await cryptography.hash('buyer@example.com'),
    await cryptography.hash('buyer@example.com'));
  assert.notEqual(await cryptography.hash('buyer@example.com'),
    await cryptography.hash('other@example.com'));
  assert.match(cryptography.randomId(), /^[0-9a-f-]{36}$/i);
  assert.ok(cryptography.randomToken().length >= 43);
});

test('rejects malformed keys and tampered ciphertext', async () => {
  await assert.rejects(createPropertyAlertCryptography({
    encryptionKeyBase64: Buffer.alloc(16).toString('base64'), lookupPepper: 'x'.repeat(32),
  }), /32 bytes/);
  const cryptography = await createPropertyAlertCryptography({
    encryptionKeyBase64: Buffer.alloc(32, 9).toString('base64'), lookupPepper: 'x'.repeat(32),
  });
  const encrypted = await cryptography.encrypt('secret');
  await assert.rejects(cryptography.decrypt(encrypted.slice(0, -2) + 'aa'));
});
