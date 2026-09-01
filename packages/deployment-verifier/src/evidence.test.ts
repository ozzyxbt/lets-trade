import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import { DeploymentEvidenceSchema } from './evidence.js';

function address(fill: number): string {
  return new PublicKey(new Uint8Array(32).fill(fill)).toBase58();
}

function evidence() {
  return {
    schemaVersion: 1,
    verifier: '@desk/deployment-verifier',
    observedAt: '2026-08-30T00:00:00.000Z',
    cluster: 'localnet',
    programId: address(1),
    usdcClassification: 'test',
    usdcProvenance: null,
    finalizedSlot: null,
    finalizedSlotRange: null,
    finalizedBlockTime: null,
    passed: false,
    checks: [
      {
        id: 'rpc.observation',
        passed: false,
        expected: 'complete',
        observed: null,
        message: 'Observation failed.',
      },
    ],
    observed: {
      genesisHash: null,
      program: null,
      protocolConfig: null,
      usdcMint: null,
      allowlist: [],
      artifacts: {
        localProgramBytesLength: null,
        localProgramBytesSha256: null,
        idlSha256: null,
      },
    },
  } as const;
}

describe('DeploymentEvidenceSchema', () => {
  it('accepts strict fail-closed diagnostic evidence', () => {
    expect(DeploymentEvidenceSchema.parse(evidence()).passed).toBe(false);
  });

  it('binds passed to all checks and requires unique ids', () => {
    expect(() => DeploymentEvidenceSchema.parse({ ...evidence(), passed: true })).toThrow();
    const value = evidence();
    expect(() =>
      DeploymentEvidenceSchema.parse({ ...value, checks: [value.checks[0], value.checks[0]] }),
    ).toThrow(/unique/);
  });

  it('rejects semantically empty passing evidence with an arbitrary passing check', () => {
    expect(() =>
      DeploymentEvidenceSchema.parse({
        ...evidence(),
        passed: true,
        finalizedSlot: '13',
        finalizedSlotRange: { first: '10', last: '13' },
        finalizedBlockTime: '1788048000',
        checks: [
          {
            id: 'arbitrary.pass',
            passed: true,
            expected: 'yes',
            observed: 'yes',
            message: 'Not sufficient deployment evidence.',
          },
        ],
      }),
    ).toThrow(/required schema-v1 checks|complete non-null/);
  });

  it('binds the closing slot and USDC provenance semantics', () => {
    expect(() =>
      DeploymentEvidenceSchema.parse({
        ...evidence(),
        finalizedSlot: '11',
        finalizedSlotRange: { first: '12', last: '13' },
      }),
    ).toThrow(/closing slot/);
    expect(() =>
      DeploymentEvidenceSchema.parse({
        ...evidence(),
        usdcClassification: 'circle_devnet',
      }),
    ).toThrow(/provenance/);
  });
});
