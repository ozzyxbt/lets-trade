import { createHash, createPublicKey, verify } from 'node:crypto';

import { decodeBase58Bytes } from '@desk/domain';

// RFC 8410 SubjectPublicKeyInfo prefix for a raw 32-byte Ed25519 public key.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const OFFER_SIGNATURE_DOMAIN_TAG = Buffer.from('DESK_OFFER_HASH', 'ascii');
const OFFER_SIGNATURE_ENVELOPE_VERSION = 1;
const OFFER_SIGNATURE_ENVELOPE_LENGTH = 48;

/** `DESK_OFFER_HASH || u8(1) || offer_hash`, exactly 48 bytes. */
export function createOfferSignatureEnvelope(offerHash: Uint8Array): Uint8Array {
  if (!(offerHash instanceof Uint8Array) || offerHash.length !== 32) {
    throw new TypeError('Offer hash must contain exactly 32 bytes.');
  }
  const envelope = new Uint8Array(OFFER_SIGNATURE_ENVELOPE_LENGTH);
  envelope.set(OFFER_SIGNATURE_DOMAIN_TAG, 0);
  envelope[OFFER_SIGNATURE_DOMAIN_TAG.length] = OFFER_SIGNATURE_ENVELOPE_VERSION;
  envelope.set(offerHash, OFFER_SIGNATURE_DOMAIN_TAG.length + 1);
  return envelope;
}

/** `DESK_OFFER_HASH || u8(1) || SHA256(canonical_offer)`, exactly 48 bytes. */
export function createCanonicalOfferSignatureEnvelope(canonicalBytes: Uint8Array): Uint8Array {
  const offerHash = createHash('sha256').update(canonicalBytes).digest();
  return createOfferSignatureEnvelope(new Uint8Array(offerHash));
}

export function verifyCanonicalOfferSignature(
  canonicalBytes: Uint8Array,
  makerAddress: string,
  signatureBase58: string,
): boolean {
  try {
    const publicKeyBytes = decodeBase58Bytes(makerAddress, 32);
    const signature = decodeBase58Bytes(signatureBase58, 64);
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyBytes)]),
      format: 'der',
      type: 'spki',
    });
    return verify(
      null,
      Buffer.from(createCanonicalOfferSignatureEnvelope(canonicalBytes)),
      key,
      Buffer.from(signature),
    );
  } catch {
    return false;
  }
}

export function verifyEd25519Signature(
  message: Uint8Array,
  signerAddress: string,
  signatureBase58: string,
): boolean {
  try {
    const publicKeyBytes = decodeBase58Bytes(signerAddress, 32);
    const signature = decodeBase58Bytes(signatureBase58, 64);
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyBytes)]),
      format: 'der',
      type: 'spki',
    });
    return verify(null, Buffer.from(message), key, Buffer.from(signature));
  } catch {
    return false;
  }
}
