const encoder = new TextEncoder();
const decoder = new TextDecoder();

function decodeBase64(value, name) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4) {
    throw new TypeError(`${name} is malformed`);
  }
  try { return Uint8Array.from(atob(value), character => character.charCodeAt(0)); }
  catch { throw new TypeError(`${name} is malformed`); }
}

function encodeBase64(value) {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64Url(value) {
  return encodeBase64(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export async function createPropertyAlertCryptography({encryptionKeyBase64, lookupPepper} = {}) {
  const encryptionBytes = decodeBase64(encryptionKeyBase64, 'encryption key');
  if (encryptionBytes.length !== 32) throw new TypeError('encryption key must be 32 bytes');
  if (typeof lookupPepper !== 'string' || lookupPepper.length < 32) {
    throw new TypeError('lookup pepper must be at least 32 characters');
  }
  const encryptionKey = await crypto.subtle.importKey('raw', encryptionBytes, 'AES-GCM', false,
    ['encrypt', 'decrypt']);
  const hashKey = await crypto.subtle.importKey('raw', encoder.encode(lookupPepper),
    {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  return {
    randomId: () => crypto.randomUUID(),
    randomToken() {
      const value = new Uint8Array(32);
      crypto.getRandomValues(value);
      return base64Url(value);
    },
    async hash(value) {
      const digest = await crypto.subtle.sign('HMAC', hashKey, encoder.encode(String(value)));
      return base64Url(new Uint8Array(digest));
    },
    async encrypt(value) {
      const iv = new Uint8Array(12);
      crypto.getRandomValues(iv);
      const ciphertext = await crypto.subtle.encrypt({name: 'AES-GCM', iv}, encryptionKey,
        encoder.encode(String(value)));
      return `v1.${base64Url(iv)}.${base64Url(new Uint8Array(ciphertext))}`;
    },
    async decrypt(value) {
      const match = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(value));
      if (!match) throw new Error('ciphertext is malformed');
      const unurl = part => decodeBase64(part.replace(/-/g, '+').replace(/_/g, '/') +
        '='.repeat((4 - part.length % 4) % 4), 'ciphertext');
      const iv = unurl(match[1]);
      if (iv.length !== 12) throw new Error('ciphertext is malformed');
      const plaintext = await crypto.subtle.decrypt({name: 'AES-GCM', iv}, encryptionKey,
        unurl(match[2]));
      return decoder.decode(plaintext);
    },
  };
}
