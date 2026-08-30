import { createHash } from 'node:crypto';

import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import { anchorDiscriminator } from './bytes.js';
import {
  decodeAllowlistEntry,
  decodeClassicSplMint,
  decodeProtocolConfig,
  decodeUpgradeableProgram,
  decodeUpgradeableProgramData,
} from './decoders.js';

function key(fill: number): PublicKey {
  return new PublicKey(new Uint8Array(32).fill(fill));
}

function u16(value: number): Uint8Array {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, true);
  return bytes;
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function u64(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}

function concat(...values: readonly Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(values));
}

describe('upgradeable-loader decoders', () => {
  it('decodes exact Program state and rejects wrong/trailing state', () => {
    expect(decodeUpgradeableProgram(concat(u32(2), key(1).toBytes()))).toEqual({
      programDataAddress: key(1).toBase58(),
    });
    expect(() => decodeUpgradeableProgram(concat(u32(1), key(1).toBytes()))).toThrow(/not Program/);
    expect(() =>
      decodeUpgradeableProgram(concat(u32(2), key(1).toBytes(), Uint8Array.of(0))),
    ).toThrow(/exactly 36/);
  });

  it('decodes mutable ProgramData at fixed offset 45', () => {
    const elf = Uint8Array.of(0x7f, 0x45, 0x4c, 0x46);
    expect(
      decodeUpgradeableProgramData(
        concat(u32(3), u64(42n), Uint8Array.of(1), key(2).toBytes(), elf),
      ),
    ).toEqual({
      lastDeployOrUpgradeSlot: 42n,
      upgradeAuthority: key(2).toBase58(),
      programBytes: elf,
    });
  });

  it('decodes immutable ProgramData at offset 45 and ignores a stale reserved authority', () => {
    const elf = Uint8Array.of(0x7f, 0x45, 0x4c, 0x46);
    const decoded = decodeUpgradeableProgramData(
      concat(u32(3), u64(7n), Uint8Array.of(0), key(3).toBytes(), elf),
    );
    expect(decoded.upgradeAuthority).toBeNull();
    expect(decoded.programBytes).toEqual(elf);
    expect(decoded.programBytes).not.toEqual(key(3).toBytes());
  });

  it('rejects invalid ProgramData state, option and empty program', () => {
    expect(() =>
      decodeUpgradeableProgramData(
        concat(u32(2), u64(0n), Uint8Array.of(0), new Uint8Array(32), Uint8Array.of(1)),
      ),
    ).toThrow(/not ProgramData/);
    expect(() =>
      decodeUpgradeableProgramData(
        concat(u32(3), u64(0n), Uint8Array.of(2), new Uint8Array(32), Uint8Array.of(1)),
      ),
    ).toThrow(/option/);
    expect(() =>
      decodeUpgradeableProgramData(concat(u32(3), u64(0n), Uint8Array.of(0), new Uint8Array(32))),
    ).toThrow(/no program bytes/);
  });
});

describe('Anchor account decoders', () => {
  it('decodes the exact 175-byte ProtocolConfig layout', () => {
    const bytes = concat(
      anchorDiscriminator('ProtocolConfig'),
      key(1).toBytes(),
      Uint8Array.of(0),
      u16(0),
      key(2).toBytes(),
      key(3).toBytes(),
      key(4).toBytes(),
      new Uint8Array(32),
      Uint8Array.of(1),
      u16(2),
      Uint8Array.of(255),
    );
    expect(bytes).toHaveLength(175);
    expect(decodeProtocolConfig(bytes)).toEqual({
      admin: key(1).toBase58(),
      paused: false,
      feeBps: 0,
      usdcMint: key(2).toBase58(),
      clusterGenesisHash: key(3).toBase58(),
      allowedTokenPrograms: [key(4).toBase58(), new PublicKey(new Uint8Array(32)).toBase58()],
      allowedTokenProgramCount: 1,
      maxGiveNfts: 2,
      bump: 255,
    });
  });

  it('rejects ProtocolConfig wrong size, discriminator and bool', () => {
    const bytes = new Uint8Array(175);
    expect(() => decodeProtocolConfig(bytes)).toThrow(/discriminator/);
    expect(() => decodeProtocolConfig(new Uint8Array(174))).toThrow(/175/);
    bytes.set(anchorDiscriminator('ProtocolConfig'));
    bytes[40] = 2;
    expect(() => decodeProtocolConfig(bytes)).toThrow(/bool/);
  });

  it('decodes exact AllowlistEntry and rejects unknown kind/trailing bytes', () => {
    const bytes = concat(
      anchorDiscriminator('AllowlistEntry'),
      Uint8Array.of(1),
      key(2).toBytes(),
      Uint8Array.of(1),
      u16(1),
      key(3).toBytes(),
      Uint8Array.of(254),
    );
    expect(bytes).toHaveLength(77);
    expect(decodeAllowlistEntry(bytes)).toEqual({
      kind: 1,
      key: key(2).toBase58(),
      active: true,
      capabilities: 1,
      addedBy: key(3).toBase58(),
      bump: 254,
    });
    const badKind = bytes.slice();
    badKind[8] = 2;
    expect(() => decodeAllowlistEntry(badKind)).toThrow(/kind/);
    expect(() => decodeAllowlistEntry(concat(bytes, Uint8Array.of(0)))).toThrow(/77/);
  });
});

describe('classic SPL mint decoder', () => {
  it('decodes COptions, u64 supply, decimals and initialized flag', () => {
    const bytes = concat(
      u32(1),
      key(1).toBytes(),
      u64(1_000_000n),
      Uint8Array.of(6, 1),
      u32(0),
      new Uint8Array(32),
    );
    expect(decodeClassicSplMint(bytes)).toEqual({
      mintAuthority: key(1).toBase58(),
      supply: 1_000_000n,
      decimals: 6,
      initialized: true,
      freezeAuthority: null,
    });
  });

  it('rejects invalid size, COption and bool while accepting stale None bodies', () => {
    expect(() => decodeClassicSplMint(new Uint8Array(81))).toThrow(/82/);
    const invalidOption = concat(u32(2), new Uint8Array(78));
    expect(() => decodeClassicSplMint(invalidOption)).toThrow(/option/);
    const staleAbsent = concat(
      u32(0),
      key(1).toBytes(),
      u64(2n),
      Uint8Array.of(6, 1),
      u32(0),
      key(2).toBytes(),
    );
    expect(decodeClassicSplMint(staleAbsent)).toMatchObject({
      mintAuthority: null,
      freezeAuthority: null,
    });
    const invalidBool = concat(
      u32(0),
      new Uint8Array(32),
      u64(2n),
      Uint8Array.of(6, 2),
      u32(0),
      new Uint8Array(32),
    );
    expect(() => decodeClassicSplMint(invalidBool)).toThrow(/bool/);
  });

  it('uses Anchor discriminator derivation compatible with SHA-256', () => {
    expect(Buffer.from(anchorDiscriminator('ProtocolConfig')).toString('hex')).toBe(
      createHash('sha256').update('account:ProtocolConfig').digest('hex').slice(0, 16),
    );
  });
});
