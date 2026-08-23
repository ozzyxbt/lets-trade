import { readFile } from 'node:fs/promises';

import { decodeCanonicalOfferBase64 } from '@desk/domain';
import { describe, expect, it } from 'vitest';

import { SolanaRpcOfferChainValidator } from './chain-validator.js';
import { SourceAccountsSchema } from './schemas.js';

const enabled = process.env.DESK_RUN_VALIDATOR_TESTS === '1';
const required = [process.env.SOLANA_RPC_HTTP, process.env.VALIDATOR_TEST_OFFER_JSON].every(
  (value) => value !== undefined && value.length > 0,
);

describe.runIf(enabled && required)('Solana RPC offer validator (gated)', () => {
  it('validates an explicitly supplied real chain fixture without mocks', async () => {
    const fixture = JSON.parse(await readFile(process.env.VALIDATOR_TEST_OFFER_JSON!, 'utf8')) as {
      readonly canonicalBytesBase64: string;
      readonly sourceAccounts: unknown;
      readonly programId: string;
      readonly clusterGenesisHash: string;
      readonly usdcMint: string;
      readonly maxGiveNfts: number;
      readonly allowedTokenPrograms: readonly string[];
    };
    const validator = new SolanaRpcOfferChainValidator({
      rpcUrl: process.env.SOLANA_RPC_HTTP!,
      programId: fixture.programId,
      clusterGenesisHash: fixture.clusterGenesisHash,
      usdcMint: fixture.usdcMint,
      maxGiveNfts: fixture.maxGiveNfts,
      allowedTokenPrograms: fixture.allowedTokenPrograms,
    });
    const result = await validator.validateForCreation({
      offer: decodeCanonicalOfferBase64(fixture.canonicalBytesBase64),
      sourceAccounts: SourceAccountsSchema.parse(fixture.sourceAccounts),
    });
    expect(BigInt(result.checkedSlot)).toBeGreaterThan(0n);
  });
});
