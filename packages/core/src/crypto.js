// Envelope encryption. Each tenant has its own data-encryption key (DEK), wrapped by a key-encryption key (KEK).
// Ciphertext v2: [0x02][4-byte DEK version][12-byte IV][16-byte GCM tag][ciphertext]; v1 (no key version) is still read.
// AAD binds each value to tenant + context (+ key version), so a value copied to another tenant or column fails to decrypt.
import { randomBytes, createCipheriv, createDecipheriv, createHmac } from 'node:crypto';

const V1 = 1, V2 = 2;

function seal(key, plaintext, aad) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  if (aad) c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([Buffer.from([V1]), iv, c.getAuthTag(), ct]);
}
function open(key, blob, aad) {
  if (!Buffer.isBuffer(blob) || blob.length < 29 || blob[0] !== V1) throw new Error('ciphertext: unknown format');
  const d = createDecipheriv('aes-256-gcm', key, blob.subarray(1, 13));
  d.setAuthTag(blob.subarray(13, 29));
  if (aad) d.setAAD(Buffer.from(aad));
  return Buffer.concat([d.update(blob.subarray(29)), d.final()]);
}

/** Local KEK for development, from DATAWIZ_DEV_KEK (64 hex chars). Production swaps in a KMS-backed provider
 *  with the same interface (OCI Vault / AWS KMS / Azure Key Vault). */
export class LocalKek {
  constructor(hex = process.env.DATAWIZ_DEV_KEK, id = 'local-dev-v1') {
    if (!/^[0-9a-f]{64}$/i.test(hex || '')) throw new Error('DATAWIZ_DEV_KEK must be 64 hex characters');
    this.key = Buffer.from(hex, 'hex');
    this.id = id;
  }
  async wrap(dek, tenantSlug) { return seal(this.key, dek, `kek:${tenantSlug}`); }
  async unwrap(wrapped, tenantSlug) { return open(this.key, wrapped, `kek:${tenantSlug}`); }
}

export function newDek() { return randomBytes(32); }

export function encrypt(dek, tenantId, context, value, keyVersion = 1) {
  if (value === null || value === undefined) return null;
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
  const head = Buffer.alloc(5); head[0] = V2; head.writeUInt32BE(keyVersion, 1);
  const body = seal(dek, buf, `${tenantId}|${context}|v${keyVersion}`).subarray(1); // drop seal's own v1 byte
  return Buffer.concat([head, body]);
}

/** DEK version a ciphertext was written with (1 for legacy v1 blobs). */
export function keyVersionOf(blob) {
  if (!Buffer.isBuffer(blob) || !blob.length) throw new Error('ciphertext: empty');
  if (blob[0] === V1) return 1;
  if (blob[0] === V2 && blob.length >= 34) return blob.readUInt32BE(1);
  throw new Error('ciphertext: unknown format');
}

export function decrypt(dek, tenantId, context, blob) {
  if (blob === null || blob === undefined) return null;
  if (blob[0] === V1) return open(dek, blob, `${tenantId}|${context}`).toString('utf8');
  const v = keyVersionOf(blob);
  return open(dek, Buffer.concat([Buffer.from([V1]), blob.subarray(5)]), `${tenantId}|${context}|v${v}`).toString('utf8');
}

/** Keyed hash for lookups on encrypted values (for example email), per tenant. */
export function lookupHash(dek, value) {
  return createHmac('sha256', dek).update(String(value).trim().toLowerCase()).digest('hex');
}
