import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { DeploymentEvidence } from '@desk/deployment-verifier';
import { describe, expect, it, vi } from 'vitest';

import {
  verifyLocalnetDeployment,
  type LocalnetDeploymentVerificationInput,
} from './deployment-verification.js';

async function fixtureInput() {
  const directory = await mkdtemp(path.join(tmpdir(), 'desk-localnet-verifier-'));
  const programArtifactPath = path.join(directory, 'desk_settlement.so');
  const idlPath = path.join(directory, 'desk_settlement.json');
  await Promise.all([
    writeFile(programArtifactPath, new Uint8Array([1, 2, 3, 4])),
    writeFile(idlPath, JSON.stringify({ name: 'desk_settlement' })),
  ]);
  return {
    rpc: {
      getGenesisHash: vi.fn(async () => '11111111111111111111111111111111'),
      getMultipleAccounts: vi.fn(async () => ({ slot: 1n, accounts: [] })),
      getProgramAccounts: vi.fn(async () => ({ slot: 1n, accounts: [] })),
      getBlockTime: vi.fn(async () => 1n),
    },
    genesisHash: '11111111111111111111111111111111',
    programId: 'BPFLoaderUpgradeab1e11111111111111111111111',
    admin: 'Vote111111111111111111111111111111111111111',
    usdcMint: 'So11111111111111111111111111111111111111112',
    usdcDecimals: 6,
    maxGiveNfts: 2 as const,
    allowlistedMints: [
      'SysvarRent111111111111111111111111111111111',
      'SysvarC1ock11111111111111111111111111111111',
    ],
    programArtifactPath,
    idlPath,
  } satisfies Omit<LocalnetDeploymentVerificationInput, 'verify'>;
}

describe('localnet deployment verification integration', () => {
  it('passes exact local fixture expectations and correlation artifacts', async () => {
    const input = await fixtureInput();
    const evidence = { passed: true } as unknown as DeploymentEvidence;
    const verify = vi.fn(async () => evidence);

    await expect(verifyLocalnetDeployment({ ...input, verify })).resolves.toBe(evidence);
    expect(verify).toHaveBeenCalledOnce();
    expect(verify).toHaveBeenCalledWith({
      rpc: input.rpc,
      expected: {
        cluster: 'localnet',
        genesisHash: input.genesisHash,
        programId: input.programId,
        admin: input.admin,
        upgradeAuthority: input.admin,
        usdcMint: input.usdcMint,
        usdcClassification: 'test',
        usdcProvenance: null,
        usdcDecimals: 6,
        maxGiveNfts: 2,
        allowedTokenPrograms: ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'],
        allowlist: input.allowlistedMints.map((key) => ({
          kind: 1,
          key,
          capabilities: 1,
          active: true,
        })),
      },
      artifactBytes: new Uint8Array([1, 2, 3, 4]),
      idl: { name: 'desk_settlement' },
      idlBytes: new TextEncoder().encode('{"name":"desk_settlement"}'),
    });
  });

  it('fails the harness when any required verifier check is not passing', async () => {
    const input = await fixtureInput();
    const verify = vi.fn(async () => ({ passed: false }) as unknown as DeploymentEvidence);

    await expect(verifyLocalnetDeployment({ ...input, verify })).rejects.toThrow(
      'did not pass every required check',
    );
  });
});
