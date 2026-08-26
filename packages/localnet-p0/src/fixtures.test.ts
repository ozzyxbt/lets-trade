import { createHash, createPublicKey, verify } from 'node:crypto';

import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import {
  createValidatorAccountDump,
  deterministicSalt,
  serializeClassicNftMetadataFixture,
  signEd25519,
} from './fixtures.js';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

describe('local-validator fixtures', () => {
  it('serializes a minimal immutable classic NFT MetadataV1 account', () => {
    const authority = Keypair.generate().publicKey;
    const mint = Keypair.generate().publicKey;
    const data = serializeClassicNftMetadataFixture({
      mint,
      updateAuthority: authority,
      name: 'Desk P0 NFT',
    });

    expect(data[0]).toBe(4);
    expect(data.slice(1, 33)).toEqual(authority.toBytes());
    expect(data.slice(33, 65)).toEqual(mint.toBytes());
    expect(data.at(-6)).toBe(1);
    expect(data.at(-5)).toBe(0);
  });

  it('creates the validator account dump shape with exact space', () => {
    const pubkey = Keypair.generate().publicKey;
    const owner = Keypair.generate().publicKey;
    const dump = createValidatorAccountDump({ pubkey, owner, data: Uint8Array.of(1, 2, 3) });

    expect(dump.pubkey).toBe(pubkey.toBase58());
    expect(dump.account.owner).toBe(owner.toBase58());
    expect(dump.account.space).toBe(3);
    expect(Buffer.from(dump.account.data[0], 'base64')).toEqual(Buffer.from([1, 2, 3]));
  });

  it('produces a valid compact Ed25519 signature from a web3 keypair', () => {
    const signer = Keypair.generate();
    const message = new TextEncoder().encode('DESK_OFFER_HASH test envelope');
    const signature = signEd25519(signer, message);
    const publicKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(signer.publicKey.toBytes())]),
      format: 'der',
      type: 'spki',
    });

    expect(signature).toHaveLength(64);
    expect(verify(null, Buffer.from(message), publicKey, Buffer.from(signature))).toBe(true);
  });

  it('uses deterministic domain-separated salts', () => {
    expect(deterministicSalt('n=1')).toBe(
      createHash('sha256').update('desk-localnet-p0:n=1').digest('hex'),
    );
    expect(deterministicSalt('n=1')).not.toBe(deterministicSalt('n=2'));
  });
});
