import { bytesToHex, decodeCanonicalOffer, hashCanonicalOffer } from '@desk/domain';
import { describe, expect, it } from 'vitest';

import {
  assertOfferSignatureVerification,
  createOfferSignatureEnvelope,
  createOfferSignatureVerificationInstruction,
  decodeOfferSignatureEnvelope,
  decodeOfferSignatureVerificationInstruction,
  OFFER_SIGNATURE_ENVELOPE_LENGTH,
} from './ed25519.js';
import { canonicalOfferBytes, MAKER, OFFER_HASH, SIGNATURE } from './test-fixtures.js';

describe('Ed25519 offer verification instruction', () => {
  it('matches the committed cross-language V1 envelope vector', () => {
    expect(bytesToHex(createOfferSignatureEnvelope(OFFER_HASH))).toBe(
      '4445534b5f4f464645525f48415348014d9163429217d0eb220d55c05e9f0fb38132c16500ad2e13c993da6247cc551b',
    );
  });

  it('uses and decodes the compact self-contained hash-envelope layout', async () => {
    const canonicalOffer = canonicalOfferBytes();
    const offerHash = await hashCanonicalOffer(decodeCanonicalOffer(canonicalOffer));
    const message = createOfferSignatureEnvelope(offerHash);
    const instruction = createOfferSignatureVerificationInstruction({
      maker: MAKER,
      offerHash,
      signature: SIGNATURE,
    });
    const data = new Uint8Array(instruction.data);
    expect(data.slice(0, 16)).toEqual(
      Uint8Array.of(
        1,
        0,
        48,
        0,
        255,
        255,
        16,
        0,
        255,
        255,
        112,
        0,
        message.length & 0xff,
        message.length >>> 8,
        255,
        255,
      ),
    );
    const decoded = decodeOfferSignatureVerificationInstruction(instruction);
    expect(decoded.publicKey).toEqual(MAKER.toBytes());
    expect(decoded.signature).toEqual(SIGNATURE);
    expect(decoded.message).toEqual(message);
    expect(decoded.message).toHaveLength(OFFER_SIGNATURE_ENVELOPE_LENGTH);
    expect(decodeOfferSignatureEnvelope(decoded.message)).toEqual(offerHash);
    expect(() =>
      assertOfferSignatureVerification(instruction, {
        publicKey: MAKER.toBytes(),
        signature: SIGNATURE,
        message,
      }),
    ).not.toThrow();
  });

  it('rejects cross-instruction references and malformed hash envelopes', async () => {
    const canonicalOffer = canonicalOfferBytes();
    const offerHash = await hashCanonicalOffer(decodeCanonicalOffer(canonicalOffer));
    const instruction = createOfferSignatureVerificationInstruction({
      maker: MAKER,
      offerHash,
      signature: SIGNATURE,
    });
    instruction.data[4] = 0;
    instruction.data[5] = 0;
    expect(() => decodeOfferSignatureVerificationInstruction(instruction)).toThrowError(
      expect.objectContaining({ code: 'INVALID_SIGNATURE' }),
    );

    const envelope = createOfferSignatureEnvelope(offerHash);
    envelope[0] = envelope[0]! ^ 1;
    expect(() => decodeOfferSignatureEnvelope(envelope)).toThrowError(
      expect.objectContaining({ code: 'INVALID_SIGNATURE' }),
    );
    expect(() => createOfferSignatureEnvelope(offerHash.subarray(1))).toThrowError(
      expect.objectContaining({ code: 'INVALID_OFFER_HASH' }),
    );
  });
});
