import { createHash, generateKeyPairSync, sign } from 'node:crypto';

import { bytesToHex, encodeBase58, hexToBytes } from '@desk/domain';
import { describe, expect, it } from 'vitest';

import {
  createCanonicalOfferSignatureEnvelope,
  createOfferSignatureEnvelope,
  verifyCanonicalOfferSignature,
} from './signature.js';

function keyMaterial() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  return {
    privateKey,
    maker: encodeBase58(new Uint8Array(spki.subarray(spki.length - 32))),
  };
}

describe('compact canonical-offer signature envelope', () => {
  it('matches the committed Rust and solana-client V1 envelope vector', () => {
    const offerHash = hexToBytes(
      '4d9163429217d0eb220d55c05e9f0fb38132c16500ad2e13c993da6247cc551b',
    );
    expect(bytesToHex(createOfferSignatureEnvelope(offerHash))).toBe(
      '4445534b5f4f464645525f48415348014d9163429217d0eb220d55c05e9f0fb38132c16500ad2e13c993da6247cc551b',
    );
    expect(() => createOfferSignatureEnvelope(offerHash.subarray(1))).toThrow(/exactly 32 bytes/);
  });

  it('encodes the exact domain, version, and canonical SHA-256 hash', () => {
    const canonical = Uint8Array.of(1, 2, 3, 4);
    const envelope = createCanonicalOfferSignatureEnvelope(canonical);
    expect(envelope).toHaveLength(48);
    expect(Buffer.from(envelope.subarray(0, 15)).toString('ascii')).toBe('DESK_OFFER_HASH');
    expect(envelope[15]).toBe(1);
    expect(envelope.subarray(16)).toEqual(
      new Uint8Array(createHash('sha256').update(canonical).digest()),
    );
  });

  it('accepts only a signature over the compact envelope', () => {
    const canonical = Uint8Array.of(9, 8, 7, 6);
    const { privateKey, maker } = keyMaterial();
    const envelopeSignature = sign(
      null,
      Buffer.from(createCanonicalOfferSignatureEnvelope(canonical)),
      privateKey,
    );
    expect(
      verifyCanonicalOfferSignature(
        canonical,
        maker,
        encodeBase58(new Uint8Array(envelopeSignature)),
      ),
    ).toBe(true);

    const legacySignature = sign(null, Buffer.from(canonical), privateKey);
    expect(
      verifyCanonicalOfferSignature(
        canonical,
        maker,
        encodeBase58(new Uint8Array(legacySignature)),
      ),
    ).toBe(false);

    const changed = canonical.slice();
    changed[0] = changed[0]! ^ 1;
    expect(
      verifyCanonicalOfferSignature(
        changed,
        maker,
        encodeBase58(new Uint8Array(envelopeSignature)),
      ),
    ).toBe(false);
  });
});
