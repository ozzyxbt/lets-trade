import { PublicKey } from '@solana/web3.js';

import { anchorDiscriminator, ByteReader, bytesEqual, DecodeError } from './bytes.js';
import { ALLOWLIST_ENTRY_SIZE, CLASSIC_SPL_MINT_SIZE, PROTOCOL_CONFIG_SIZE } from './constants.js';

function exactSize(bytes: Uint8Array, expected: number, label: string): void {
  if (bytes.length !== expected) {
    throw new DecodeError(`${label} must contain exactly ${expected} bytes`);
  }
}

function anchorAccount(bytes: Uint8Array, name: string, size: number): ByteReader {
  exactSize(bytes, size, name);
  const reader = new ByteReader(bytes, name);
  if (!bytesEqual(reader.bytes(8, 'discriminator'), anchorDiscriminator(name))) {
    throw new DecodeError(`${name} discriminator mismatch`);
  }
  return reader;
}

export type UpgradeableProgram = Readonly<{ programDataAddress: string }>;

export function decodeUpgradeableProgram(bytes: Uint8Array): UpgradeableProgram {
  exactSize(bytes, 36, 'UpgradeableProgram');
  const reader = new ByteReader(bytes, 'UpgradeableProgram');
  if (reader.u32('state') !== 2) throw new DecodeError('UpgradeableProgram state is not Program');
  const value = { programDataAddress: reader.pubkey('programdata_address') };
  reader.assertDone();
  return value;
}

export type UpgradeableProgramData = Readonly<{
  lastDeployOrUpgradeSlot: bigint;
  upgradeAuthority: string | null;
  programBytes: Uint8Array;
}>;

export function decodeUpgradeableProgramData(bytes: Uint8Array): UpgradeableProgramData {
  const reader = new ByteReader(bytes, 'UpgradeableProgramData');
  if (reader.u32('state') !== 3)
    throw new DecodeError('UpgradeableProgramData state is not ProgramData');
  const lastDeployOrUpgradeSlot = reader.u64('slot');
  const authorityOption = reader.u8('upgrade_authority.option');
  if (authorityOption !== 0 && authorityOption !== 1) {
    throw new DecodeError('UpgradeableProgramData authority option is invalid');
  }
  // UpgradeableLoader always reserves the maximum 45-byte ProgramData metadata
  // header. A Some -> None authority update can leave stale bytes in the
  // reserved region because bincode writes only the shorter None encoding.
  // Those bytes are deliberately ignored; ELF still begins at offset 45.
  const authorityBytes = reader.bytes(32, 'upgrade_authority.reserved');
  const upgradeAuthority = authorityOption === 1 ? new PublicKey(authorityBytes).toBase58() : null;
  const programBytes = reader.bytes(reader.remaining, 'program_bytes');
  if (programBytes.length === 0)
    throw new DecodeError('UpgradeableProgramData has no program bytes');
  reader.assertDone();
  return { lastDeployOrUpgradeSlot, upgradeAuthority, programBytes };
}

export type ProtocolConfigAccount = Readonly<{
  admin: string;
  paused: boolean;
  feeBps: number;
  usdcMint: string;
  clusterGenesisHash: string;
  allowedTokenPrograms: readonly [string, string];
  allowedTokenProgramCount: number;
  maxGiveNfts: number;
  bump: number;
}>;

export function decodeProtocolConfig(bytes: Uint8Array): ProtocolConfigAccount {
  const reader = anchorAccount(bytes, 'ProtocolConfig', PROTOCOL_CONFIG_SIZE);
  const value: ProtocolConfigAccount = {
    admin: reader.pubkey('admin'),
    paused: reader.bool('paused'),
    feeBps: reader.u16('fee_bps'),
    usdcMint: reader.pubkey('usdc_mint'),
    clusterGenesisHash: new PublicKey(reader.bytes(32, 'cluster_genesis_hash')).toBase58(),
    allowedTokenPrograms: [
      reader.pubkey('allowed_token_programs[0]'),
      reader.pubkey('allowed_token_programs[1]'),
    ],
    allowedTokenProgramCount: reader.u8('allowed_token_program_count'),
    maxGiveNfts: reader.u16('max_give_nfts'),
    bump: reader.u8('bump'),
  };
  reader.assertDone();
  return value;
}

export type AllowlistEntryAccount = Readonly<{
  kind: number;
  key: string;
  active: boolean;
  capabilities: number;
  addedBy: string;
  bump: number;
}>;

export function decodeAllowlistEntry(bytes: Uint8Array): AllowlistEntryAccount {
  const reader = anchorAccount(bytes, 'AllowlistEntry', ALLOWLIST_ENTRY_SIZE);
  const value: AllowlistEntryAccount = {
    kind: reader.u8('kind'),
    key: reader.pubkey('key'),
    active: reader.bool('active'),
    capabilities: reader.u16('capabilities'),
    addedBy: reader.pubkey('added_by'),
    bump: reader.u8('bump'),
  };
  reader.assertDone();
  if (value.kind !== 0 && value.kind !== 1) throw new DecodeError('AllowlistEntry kind is invalid');
  return value;
}

export type ClassicSplMint = Readonly<{
  mintAuthority: string | null;
  supply: bigint;
  decimals: number;
  initialized: boolean;
  freezeAuthority: string | null;
}>;

function cOptionPubkey(reader: ByteReader, field: string): string | null {
  const option = reader.u32(`${field}.option`);
  const address = reader.pubkey(`${field}.address`);
  // SPL Token's COption packer writes only the None tag and may leave the
  // previous key bytes intact. Consume but do not interpret that stale body.
  if (option === 0) return null;
  if (option !== 1) throw new DecodeError(`${field} option is invalid`);
  return address;
}

export function decodeClassicSplMint(bytes: Uint8Array): ClassicSplMint {
  exactSize(bytes, CLASSIC_SPL_MINT_SIZE, 'ClassicSplMint');
  const reader = new ByteReader(bytes, 'ClassicSplMint');
  const mintAuthority = cOptionPubkey(reader, 'mint_authority');
  const supply = reader.u64('supply');
  const decimals = reader.u8('decimals');
  const initialized = reader.bool('is_initialized');
  const freezeAuthority = cOptionPubkey(reader, 'freeze_authority');
  reader.assertDone();
  return { mintAuthority, supply, decimals, initialized, freezeAuthority };
}
