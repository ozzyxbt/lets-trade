import { readFile } from 'node:fs/promises';

import {
  verifyDeployment,
  type DeploymentEvidence,
  type FinalizedRpcClient,
  type VerifyDeploymentInput,
} from '@desk/deployment-verifier';
import { CLASSIC_TOKEN_PROGRAM_ID } from '@desk/solana-client';

const CLASSIC_SPL_SETTLEMENT_CAPABILITY = 1;

type DeploymentVerifier = (input: VerifyDeploymentInput) => Promise<DeploymentEvidence>;

export type LocalnetDeploymentVerificationInput = Readonly<{
  rpc: FinalizedRpcClient;
  genesisHash: string;
  programId: string;
  admin: string;
  usdcMint: string;
  usdcDecimals: number;
  maxGiveNfts: 1 | 2;
  allowlistedMints: readonly string[];
  programArtifactPath: string;
  idlPath: string;
  verify?: DeploymentVerifier;
}>;

/**
 * Re-verifies the exact disposable deployment while its validator is still
 * available. This is a required local harness gate, not devnet/release proof.
 */
export async function verifyLocalnetDeployment(
  input: LocalnetDeploymentVerificationInput,
): Promise<DeploymentEvidence> {
  const [artifactBytes, idlBytes] = await Promise.all([
    readFile(input.programArtifactPath),
    readFile(input.idlPath),
  ]);
  const idl: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(idlBytes));
  const runVerifier = input.verify ?? verifyDeployment;
  const evidence = await runVerifier({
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
      usdcDecimals: input.usdcDecimals,
      maxGiveNfts: input.maxGiveNfts,
      allowedTokenPrograms: [CLASSIC_TOKEN_PROGRAM_ID.toBase58()],
      allowlist: input.allowlistedMints.map((key) => ({
        kind: 1 as const,
        key,
        capabilities: CLASSIC_SPL_SETTLEMENT_CAPABILITY,
        active: true,
      })),
    },
    artifactBytes: new Uint8Array(artifactBytes),
    idl,
    idlBytes: new Uint8Array(idlBytes),
  });
  if (!evidence.passed) {
    throw new Error('Read-only local deployment verification did not pass every required check.');
  }
  return evidence;
}
