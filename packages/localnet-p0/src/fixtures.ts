import { createHash, createPrivateKey, sign } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Keypair, PublicKey } from '@solana/web3.js';

import { METAPLEX_TOKEN_METADATA_PROGRAM_ID, deriveMetadataPda } from '@desk/solana-client';

const METADATA_V1_KEY = 4;
const NON_FUNGIBLE_TOKEN_STANDARD = 0;
const ED25519_PKCS8_SEED_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export type ValidatorAccountDump = Readonly<{
  pubkey: string;
  account: Readonly<{
    lamports: number;
    data: readonly [string, 'base64'];
    owner: string;
    executable: false;
    rentEpoch: number;
    space: number;
  }>;
}>;

class BorshFixtureWriter {
  readonly #parts: Buffer[] = [];

  public u8(value: number): this {
    this.#parts.push(Buffer.from([value]));
    return this;
  }

  public u16(value: number): this {
    const output = Buffer.alloc(2);
    output.writeUInt16LE(value);
    this.#parts.push(output);
    return this;
  }

  public bytes(value: Uint8Array): this {
    this.#parts.push(Buffer.from(value));
    return this;
  }

  public string(value: string): this {
    const encoded = Buffer.from(value, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32LE(encoded.length);
    this.#parts.push(length, encoded);
    return this;
  }

  public finish(): Uint8Array {
    return new Uint8Array(Buffer.concat(this.#parts));
  }
}

/**
 * Minimal Metaplex MetadataV1 fixture accepted by mpl-token-metadata 5.1.1.
 * It is loaded only into a disposable validator genesis; no fake metadata is
 * ever submitted to devnet or mainnet.
 */
export function serializeClassicNftMetadataFixture(input: {
  mint: PublicKey;
  updateAuthority: PublicKey;
  name: string;
}): Uint8Array {
  return new BorshFixtureWriter()
    .u8(METADATA_V1_KEY)
    .bytes(input.updateAuthority.toBytes())
    .bytes(input.mint.toBytes())
    .string(input.name)
    .string('DESK-P0')
    .string('https://invalid.local/desk-p0.json')
    .u16(0)
    .u8(0) // creators: None
    .u8(0) // primary_sale_happened: false
    .u8(0) // is_mutable: false
    .u8(0) // edition_nonce: None
    .u8(1) // token_standard: Some
    .u8(NON_FUNGIBLE_TOKEN_STANDARD)
    .u8(0) // collection: None
    .u8(0) // uses: None
    .u8(0) // collection_details: None
    .u8(0) // programmable_config: None
    .finish();
}

export function createValidatorAccountDump(input: {
  pubkey: PublicKey;
  owner: PublicKey;
  data: Uint8Array;
  lamports?: number;
}): ValidatorAccountDump {
  return {
    pubkey: input.pubkey.toBase58(),
    account: {
      lamports: input.lamports ?? 10_000_000,
      data: [Buffer.from(input.data).toString('base64'), 'base64'],
      owner: input.owner.toBase58(),
      executable: false,
      rentEpoch: 0,
      space: input.data.length,
    },
  };
}

export async function writeKeypairFile(filePath: string, keypair: Keypair): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify([...keypair.secretKey])}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await chmod(filePath, 0o600);
}

export async function writeMetadataFixture(input: {
  directory: string;
  mint: PublicKey;
  updateAuthority: PublicKey;
  name: string;
}): Promise<{ address: PublicKey; filePath: string }> {
  const address = deriveMetadataPda(input.mint).address;
  const data = serializeClassicNftMetadataFixture(input);
  const dump = createValidatorAccountDump({
    pubkey: address,
    owner: METAPLEX_TOKEN_METADATA_PROGRAM_ID,
    data,
  });
  await mkdir(input.directory, { recursive: true });
  const filePath = path.join(input.directory, `${address.toBase58()}.json`);
  await writeFile(filePath, `${JSON.stringify(dump, null, 2)}\n`, 'utf8');
  return { address, filePath };
}

/** Uses Node's audited Ed25519 implementation without adding a signing dependency. */
export function signEd25519(keypair: Keypair, message: Uint8Array): Uint8Array {
  const seed = keypair.secretKey.subarray(0, 32);
  const key = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_SEED_PREFIX, Buffer.from(seed)]),
    format: 'der',
    type: 'pkcs8',
  });
  const signature = sign(null, Buffer.from(message), key);
  if (signature.length !== 64) throw new Error('Node returned a non-canonical Ed25519 signature.');
  return new Uint8Array(signature);
}

export function deterministicSalt(label: string): string {
  return createHash('sha256').update(`desk-localnet-p0:${label}`, 'utf8').digest('hex');
}
