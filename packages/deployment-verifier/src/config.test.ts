import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import { loadDeploymentVerifierConfig } from './config.js';
import { CLASSIC_SPL_TOKEN_PROGRAM_ID, SCAFFOLD_PROGRAM_ID } from './constants.js';

function address(fill: number): string {
  return new PublicKey(new Uint8Array(32).fill(fill)).toBase58();
}

function environment(): NodeJS.ProcessEnv {
  return {
    DESK_VERIFY_CLUSTER: 'localnet',
    DESK_VERIFY_RPC_URL: 'http://127.0.0.1:8899',
    DESK_VERIFY_GENESIS_HASH: address(1),
    DESK_VERIFY_PROGRAM_ID: SCAFFOLD_PROGRAM_ID,
    DESK_VERIFY_ADMIN: address(2),
    DESK_VERIFY_UPGRADE_AUTHORITY: address(2),
    DESK_VERIFY_USDC_MINT: address(3),
    DESK_VERIFY_USDC_DECIMALS: '6',
    DESK_VERIFY_USDC_CLASSIFICATION: 'test',
    DESK_VERIFY_MAX_GIVE_NFTS: '2',
    DESK_VERIFY_ALLOWED_TOKEN_PROGRAMS: CLASSIC_SPL_TOKEN_PROGRAM_ID.toBase58(),
    DESK_VERIFY_ALLOWLIST_JSON: JSON.stringify([
      { kind: 1, key: address(4), capabilities: 1, active: true },
    ]),
  };
}

describe('loadDeploymentVerifierConfig', () => {
  it('loads a strict localnet configuration', () => {
    const config = loadDeploymentVerifierConfig({
      ...environment(),
      DESK_VERIFY_USDC_PROVENANCE_JSON: '',
      DESK_VERIFY_PROGRAM_ARTIFACT: '',
      DESK_VERIFY_IDL: '',
      DESK_VERIFY_EVIDENCE_OUT: '',
    });
    expect(config.expected).toMatchObject({
      cluster: 'localnet',
      maxGiveNfts: 2,
      usdcClassification: 'test',
      usdcProvenance: null,
    });
  });

  it('allows an empty expected allowlist so the engine can emit an explicit failed gate', () => {
    expect(
      loadDeploymentVerifierConfig({
        ...environment(),
        DESK_VERIFY_ALLOWLIST_JSON: '[]',
      }).expected.allowlist,
    ).toEqual([]);
  });

  it('accepts immutable authority only through explicit none', () => {
    const env = environment();
    env.DESK_VERIFY_UPGRADE_AUTHORITY = 'none';
    expect(loadDeploymentVerifierConfig(env).expected.upgradeAuthority).toBeNull();
  });

  it('rejects unknown scoped variables, missing fields, duplicates and unknown capabilities', () => {
    expect(() => loadDeploymentVerifierConfig({ ...environment(), DESK_VERIFY_TYPO: 'x' })).toThrow(
      /Unknown/,
    );
    const missing = environment();
    delete missing.DESK_VERIFY_ADMIN;
    expect(() => loadDeploymentVerifierConfig(missing)).toThrow();
    const duplicate = environment();
    duplicate.DESK_VERIFY_ALLOWLIST_JSON = JSON.stringify([
      { kind: 1, key: address(4), capabilities: 1, active: true },
      { kind: 1, key: address(4), capabilities: 1, active: false },
    ]);
    expect(() => loadDeploymentVerifierConfig(duplicate)).toThrow(/Duplicate/);
    const capability = environment();
    capability.DESK_VERIFY_ALLOWLIST_JSON = JSON.stringify([
      { kind: 1, key: address(4), capabilities: 4, active: true },
    ]);
    expect(() => loadDeploymentVerifierConfig(capability)).toThrow();
  });

  it('rejects unsafe RPC transports and credentials', () => {
    expect(() =>
      loadDeploymentVerifierConfig({ ...environment(), DESK_VERIFY_RPC_URL: 'http://example.com' }),
    ).toThrow(/loopback/);
    expect(() =>
      loadDeploymentVerifierConfig({
        ...environment(),
        DESK_VERIFY_RPC_URL: 'http://u:p@127.0.0.1:8899',
      }),
    ).toThrow(/credentials/);
    const devnet = {
      ...environment(),
      DESK_VERIFY_CLUSTER: 'devnet',
      DESK_VERIFY_RPC_URL: 'http://api.devnet.solana.com',
      DESK_VERIFY_PROGRAM_ID: address(9),
    };
    expect(() => loadDeploymentVerifierConfig(devnet)).toThrow(/HTTPS/);
  });

  it('rejects the scaffold program id on devnet', () => {
    expect(() =>
      loadDeploymentVerifierConfig({
        ...environment(),
        DESK_VERIFY_CLUSTER: 'devnet',
        DESK_VERIFY_RPC_URL: 'https://api.devnet.solana.com',
      }),
    ).toThrow(/scaffold/);
  });

  it('requires exact pinned Circle provenance and forbids it for test mint', () => {
    const circle = {
      ...environment(),
      DESK_VERIFY_CLUSTER: 'devnet',
      DESK_VERIFY_RPC_URL: 'https://api.devnet.solana.com',
      DESK_VERIFY_PROGRAM_ID: address(9),
      DESK_VERIFY_USDC_CLASSIFICATION: 'circle_devnet',
    };
    expect(() => loadDeploymentVerifierConfig(circle)).toThrow(/provenance/);
    expect(
      loadDeploymentVerifierConfig({
        ...circle,
        DESK_VERIFY_USDC_PROVENANCE_JSON: JSON.stringify({
          authority: 'circle',
          sourceUrl: 'https://developers.circle.com/stablecoins/usdc-contract-addresses',
          mint: address(3),
        }),
      }).expected.usdcClassification,
    ).toBe('circle_devnet');
    expect(() =>
      loadDeploymentVerifierConfig({
        ...environment(),
        DESK_VERIFY_USDC_PROVENANCE_JSON: JSON.stringify({
          authority: 'circle',
          sourceUrl: 'https://developers.circle.com/example',
          mint: address(3),
        }),
      }),
    ).toThrow(/must not claim/);
  });
});
