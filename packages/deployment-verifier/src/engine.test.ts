import { createHash } from 'node:crypto';

import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import { anchorDiscriminator } from './bytes.js';
import type { DeploymentExpectation } from './config.js';
import {
  BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
  CLASSIC_SPL_TOKEN_PROGRAM_ID,
  REQUIRED_IDL_INSTRUCTIONS,
  SCAFFOLD_PROGRAM_ID,
} from './constants.js';
import { evaluateDeployment, verifyDeployment, type DeploymentSnapshot } from './engine.js';
import { DeploymentEvidenceSchema } from './evidence.js';
import type { FinalizedRpcClient, RpcAccount } from './rpc.js';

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

function instructionDiscriminator(name: string): readonly number[] {
  return [...createHash('sha256').update(`global:${name}`).digest().subarray(0, 8)];
}

function idl(programId: string): unknown {
  return {
    address: programId,
    metadata: { name: 'desk_settlement' },
    instructions: REQUIRED_IDL_INSTRUCTIONS.map((name) => ({
      name,
      discriminator: instructionDiscriminator(name),
    })),
    accounts: [
      {
        name: 'ProtocolConfig',
        discriminator: [...anchorDiscriminator('ProtocolConfig')],
      },
    ],
  };
}

type Fixture = Readonly<{
  expected: DeploymentExpectation;
  snapshot: DeploymentSnapshot;
  artifactBytes: Uint8Array;
  idl: unknown;
  idlBytes: Uint8Array;
  addresses: Readonly<{ programData: string; config: string; allowlist: string }>;
}>;

function fixture(): Fixture {
  const programId = SCAFFOLD_PROGRAM_ID;
  const admin = key(2).toBase58();
  const genesisHash = key(3).toBase58();
  const usdcMint = key(4).toBase58();
  const allowlistKey = key(5).toBase58();
  const program = new PublicKey(programId);
  const [programDataAddress] = PublicKey.findProgramAddressSync(
    [program.toBytes()],
    BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
  );
  const [configAddress, configBump] = PublicKey.findProgramAddressSync(
    [new TextEncoder().encode('config')],
    program,
  );
  const [allowlistAddress, allowlistBump] = PublicKey.findProgramAddressSync(
    [new TextEncoder().encode('allow'), Uint8Array.of(1), new PublicKey(allowlistKey).toBytes()],
    program,
  );
  const artifactBytes = Uint8Array.of(0x7f, 0x45, 0x4c, 0x46, 1, 2, 3);
  const rawIdl = idl(programId);
  const idlBytes = new TextEncoder().encode(`${JSON.stringify(rawIdl, null, 2)}\n`);
  const expected: DeploymentExpectation = {
    cluster: 'localnet',
    genesisHash,
    programId,
    admin,
    upgradeAuthority: admin,
    usdcMint,
    usdcDecimals: 6,
    usdcClassification: 'test',
    usdcProvenance: null,
    maxGiveNfts: 2,
    allowedTokenPrograms: [CLASSIC_SPL_TOKEN_PROGRAM_ID.toBase58()],
    allowlist: [{ kind: 1, key: allowlistKey, capabilities: 1, active: true }],
  };
  const programAccount: RpcAccount = {
    owner: BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58(),
    executable: true,
    data: concat(u32(2), programDataAddress.toBytes()),
  };
  const programDataAccount: RpcAccount = {
    owner: BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58(),
    executable: false,
    data: concat(
      u32(3),
      u64(5n),
      Uint8Array.of(1),
      new PublicKey(admin).toBytes(),
      artifactBytes,
      new Uint8Array(12),
    ),
  };
  const configAccount: RpcAccount = {
    owner: programId,
    executable: false,
    data: concat(
      anchorDiscriminator('ProtocolConfig'),
      new PublicKey(admin).toBytes(),
      Uint8Array.of(0),
      u16(0),
      new PublicKey(usdcMint).toBytes(),
      new PublicKey(genesisHash).toBytes(),
      CLASSIC_SPL_TOKEN_PROGRAM_ID.toBytes(),
      new Uint8Array(32),
      Uint8Array.of(1),
      u16(2),
      Uint8Array.of(configBump),
    ),
  };
  const usdcAccount: RpcAccount = {
    owner: CLASSIC_SPL_TOKEN_PROGRAM_ID.toBase58(),
    executable: false,
    data: concat(
      u32(1),
      key(8).toBytes(),
      u64(1_000_000n),
      Uint8Array.of(6, 1),
      u32(0),
      new Uint8Array(32),
    ),
  };
  const allowlistAccount: RpcAccount = {
    owner: programId,
    executable: false,
    data: concat(
      anchorDiscriminator('AllowlistEntry'),
      Uint8Array.of(1),
      new PublicKey(allowlistKey).toBytes(),
      Uint8Array.of(1),
      u16(1),
      new PublicKey(admin).toBytes(),
      Uint8Array.of(allowlistBump),
    ),
  };
  const accounts = [programAccount, programDataAccount, configAccount, usdcAccount];
  const enumerated = [{ address: allowlistAddress.toBase58(), account: allowlistAccount }];
  return {
    expected,
    artifactBytes,
    idl: rawIdl,
    idlBytes,
    addresses: {
      programData: programDataAddress.toBase58(),
      config: configAddress.toBase58(),
      allowlist: allowlistAddress.toBase58(),
    },
    snapshot: {
      observedAt: '2026-08-30T00:00:00.000Z',
      genesisHash,
      allowlistFirst: { slot: 10n, accounts: enumerated },
      coreFirst: { slot: 11n, accounts },
      allowlistLast: { slot: 12n, accounts: enumerated },
      coreLast: { slot: 13n, accounts },
      finalizedBlockTime: 1_788_048_000n,
    },
  };
}

function outcome(evidence: ReturnType<typeof evaluateDeployment>, id: string): boolean {
  return evidence.checks.find((check) => check.id === id)!.passed;
}

describe('evaluateDeployment', () => {
  it('passes a stable finalized deployment and reports only observed facts', () => {
    const value = fixture();
    const evidence = evaluateDeployment(value.snapshot, value.expected, {
      artifactBytes: value.artifactBytes,
      idl: value.idl,
      idlBytes: value.idlBytes,
    });
    expect(evidence.passed).toBe(true);
    expect(evidence.finalizedSlotRange).toEqual({ first: '10', last: '13' });
    expect(evidence.observed.program?.lastDeployOrUpgradeSlot).toBe('5');
    expect(evidence.observed.allowlist).toHaveLength(1);
    expect(JSON.stringify(evidence)).not.toContain('rpcUrl');
    expect(() =>
      DeploymentEvidenceSchema.parse({ ...evidence, checks: evidence.checks.slice(1) }),
    ).toThrow(/required schema-v1 checks/);
    expect(() =>
      DeploymentEvidenceSchema.parse({
        ...evidence,
        checks: [
          ...evidence.checks,
          {
            id: 'unknown.check',
            passed: true,
            expected: null,
            observed: null,
            message: 'Unknown checks cannot expand a passing evidence schema.',
          },
        ],
      }),
    ).toThrow(/required schema-v1 checks/);
    expect(() =>
      DeploymentEvidenceSchema.parse({
        ...evidence,
        usdcClassification: 'circle_devnet',
        usdcProvenance: {
          authority: 'circle',
          sourceUrl: 'https://developers.circle.com/stablecoins/usdc-contract-addresses',
          mint: evidence.observed.protocolConfig!.usdcMint,
        },
      }),
    ).toThrow(/only valid for the devnet cluster/);
    expect(() =>
      DeploymentEvidenceSchema.parse({
        ...evidence,
        cluster: 'devnet',
        usdcClassification: 'circle_devnet',
        usdcProvenance: {
          authority: 'circle',
          sourceUrl: 'https://developers.circle.com/stablecoins/usdc-contract-addresses',
          mint: key(9).toBase58(),
        },
      }),
    ).toThrow(/must match the observed ProtocolConfig USDC mint/);
  });

  it('requires exact local program and raw IDL artifacts for a passing result', () => {
    const value = fixture();
    const evidence = evaluateDeployment(value.snapshot, value.expected);
    expect(evidence.passed).toBe(false);
    expect(outcome(evidence, 'artifact.program.present')).toBe(false);
    expect(outcome(evidence, 'artifact.idl.raw-present')).toBe(false);
    expect(outcome(evidence, 'artifact.idl.present')).toBe(false);
  });

  it('accepts immutable ProgramData with stale reserved authority bytes and the immutable check set', () => {
    const value = fixture();
    const core = [...value.snapshot.coreLast.accounts];
    const programData = core[1]!;
    const data = programData.data.slice();
    data[12] = 0;
    core[1] = { ...programData, data };
    const evidence = evaluateDeployment(
      {
        ...value.snapshot,
        coreFirst: { slot: 11n, accounts: core },
        coreLast: { slot: 13n, accounts: core },
      },
      { ...value.expected, upgradeAuthority: null },
      { artifactBytes: value.artifactBytes, idl: value.idl, idlBytes: value.idlBytes },
    );
    expect(evidence.passed).toBe(true);
    expect(evidence.observed.program?.upgradeAuthority).toBeNull();
    expect(evidence.checks.some((check) => check.id === 'programdata.authority-is-admin')).toBe(
      false,
    );
  });

  it('emits an explicit failed gate for an empty expected allowlist', () => {
    const value = fixture();
    const evidence = evaluateDeployment(
      {
        ...value.snapshot,
        allowlistFirst: { slot: 10n, accounts: [] },
        allowlistLast: { slot: 12n, accounts: [] },
      },
      { ...value.expected, allowlist: [] },
      { artifactBytes: value.artifactBytes, idl: value.idl, idlBytes: value.idlBytes },
    );
    expect(outcome(evidence, 'allowlist.expected-nonempty')).toBe(false);
    expect(outcome(evidence, 'allowlist.exact-set')).toBe(true);
    expect(evidence.passed).toBe(false);
  });

  it('rejects nonzero ProgramData capacity tail and artifact mismatch', () => {
    const value = fixture();
    const badArtifact = value.artifactBytes.slice();
    badArtifact[0] = badArtifact[0]! ^ 1;
    const mismatch = evaluateDeployment(value.snapshot, value.expected, {
      artifactBytes: badArtifact,
      idl: value.idl,
      idlBytes: value.idlBytes,
    });
    expect(outcome(mismatch, 'artifact.program-prefix')).toBe(false);

    const core = [...value.snapshot.coreLast.accounts];
    const programData = core[1]!;
    const data = programData.data.slice();
    data[data.length - 1] = 1;
    core[1] = { ...programData, data };
    const nonzero = evaluateDeployment(
      {
        ...value.snapshot,
        coreFirst: { slot: 11n, accounts: core },
        coreLast: { slot: 13n, accounts: core },
      },
      value.expected,
      { artifactBytes: value.artifactBytes, idl: value.idl, idlBytes: value.idlBytes },
    );
    expect(outcome(nonzero, 'artifact.program-padding')).toBe(false);
  });

  it('fails changed reads and regressing slots', () => {
    const value = fixture();
    const changed = [...value.snapshot.coreLast.accounts];
    changed[3] = { ...changed[3]!, executable: true };
    const evidence = evaluateDeployment(
      {
        ...value.snapshot,
        allowlistLast: { ...value.snapshot.allowlistLast, slot: 9n },
        coreLast: { slot: 13n, accounts: changed },
      },
      value.expected,
      { artifactBytes: value.artifactBytes, idl: value.idl, idlBytes: value.idlBytes },
    );
    expect(outcome(evidence, 'rpc.finalized-window-order')).toBe(false);
    expect(outcome(evidence, 'rpc.core-stable')).toBe(false);
  });

  it('binds config genesis, admin, token slots, limit and bump', () => {
    const value = fixture();
    const core = [...value.snapshot.coreLast.accounts];
    const config = core[2]!;
    const data = config.data.slice();
    data.set(key(9).toBytes(), 43); // usdc mint offset after discriminator/admin/bool/u16
    core[2] = { ...config, data };
    const evidence = evaluateDeployment(
      {
        ...value.snapshot,
        coreFirst: { slot: 11n, accounts: core },
        coreLast: { slot: 13n, accounts: core },
      },
      value.expected,
      { artifactBytes: value.artifactBytes, idl: value.idl, idlBytes: value.idlBytes },
    );
    expect(outcome(evidence, 'config.usdc-mint')).toBe(false);
  });

  it('rejects oversized discriminator matches and unexpected allowlist entries', () => {
    const value = fixture();
    const oversized: RpcAccount = {
      owner: value.expected.programId,
      executable: false,
      data: concat(value.snapshot.allowlistLast.accounts[0]!.account.data, Uint8Array.of(0)),
    };
    const enumerated = [
      ...value.snapshot.allowlistLast.accounts,
      { address: key(9).toBase58(), account: oversized },
    ];
    const evidence = evaluateDeployment(
      {
        ...value.snapshot,
        allowlistFirst: { slot: 10n, accounts: enumerated },
        allowlistLast: { slot: 12n, accounts: enumerated },
      },
      value.expected,
      { artifactBytes: value.artifactBytes, idl: value.idl, idlBytes: value.idlBytes },
    );
    expect(outcome(evidence, 'allowlist.all-layouts')).toBe(false);
  });

  it('rejects wrong allowlist PDA, bump, admin, unknown bits and active entries without classic capability', () => {
    const value = fixture();
    const original = value.snapshot.allowlistLast.accounts[0]!;
    const data = original.account.data.slice();
    data[42] = 2; // capabilities = 2 (Token-2022 only) for active entry
    data[43] = 0;
    data.set(key(9).toBytes(), 44); // added_by
    data[76] = data[76]! ^ 1; // bump
    const candidate = { address: key(10).toBase58(), account: { ...original.account, data } };
    const evidence = evaluateDeployment(
      {
        ...value.snapshot,
        allowlistFirst: { slot: 10n, accounts: [candidate] },
        allowlistLast: { slot: 12n, accounts: [candidate] },
      },
      value.expected,
      { artifactBytes: value.artifactBytes, idl: value.idl, idlBytes: value.idlBytes },
    );
    expect(outcome(evidence, 'allowlist.pda-policy')).toBe(false);
    expect(outcome(evidence, 'allowlist.exact-set')).toBe(false);
  });

  it('rejects wrong IDL address, instruction discriminator and raw-document mismatch', () => {
    const value = fixture();
    const bad = structuredClone(value.idl) as {
      address: string;
      instructions: Array<{ discriminator: number[] }>;
    };
    bad.address = key(9).toBase58();
    bad.instructions[0]!.discriminator[0] = bad.instructions[0]!.discriminator[0]! ^ 1;
    const evidence = evaluateDeployment(value.snapshot, value.expected, {
      artifactBytes: value.artifactBytes,
      idl: bad,
      idlBytes: value.idlBytes,
    });
    expect(outcome(evidence, 'artifact.idl.address')).toBe(false);
    expect(outcome(evidence, 'artifact.idl.instruction-discriminators')).toBe(false);
    expect(outcome(evidence, 'artifact.idl.raw-json')).toBe(false);
  });
});

describe('verifyDeployment', () => {
  it('performs an ordered finalized stable-read window with minContextSlot', async () => {
    const value = fixture();
    const calls: string[] = [];
    let enumeration = 0;
    let core = 0;
    const rpc: FinalizedRpcClient = {
      async getGenesisHash() {
        calls.push('genesis');
        return value.expected.genesisHash;
      },
      async getProgramAccounts(_programId, _filter, options) {
        calls.push(`allow:${options?.minContextSlot?.toString() ?? 'none'}`);
        const result =
          enumeration === 0 ? value.snapshot.allowlistFirst : value.snapshot.allowlistLast;
        enumeration += 1;
        return result;
      },
      async getMultipleAccounts(_addresses, options) {
        calls.push(`core:${options?.minContextSlot?.toString() ?? 'none'}`);
        const result = core === 0 ? value.snapshot.coreFirst : value.snapshot.coreLast;
        core += 1;
        return result;
      },
      async getBlockTime(slot) {
        calls.push(`time:${slot.toString()}`);
        return value.snapshot.finalizedBlockTime;
      },
    };
    const evidence = await verifyDeployment({
      rpc,
      expected: value.expected,
      artifactBytes: value.artifactBytes,
      idl: value.idl,
      idlBytes: value.idlBytes,
      observedAt: value.snapshot.observedAt,
    });
    expect(evidence.passed).toBe(true);
    expect(calls).toEqual(['genesis', 'allow:none', 'core:10', 'allow:11', 'core:12', 'time:13']);
  });

  it('returns non-evidence on RPC failure without leaking the cause', async () => {
    const value = fixture();
    const rpc = {
      async getGenesisHash(): Promise<string> {
        throw new Error('https://secret.example/?api-key=do-not-leak');
      },
    } as FinalizedRpcClient;
    const evidence = await verifyDeployment({ rpc, expected: value.expected });
    expect(evidence.passed).toBe(false);
    expect(evidence.checks[0]!.id).toBe('rpc.observation');
    expect(JSON.stringify(evidence)).not.toContain('do-not-leak');
  });
});
