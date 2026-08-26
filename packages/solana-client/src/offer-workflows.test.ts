import { encodeCanonicalOffer } from '@desk/domain';
import { describe, expect, it } from 'vitest';

import { CLASSIC_TOKEN_PROGRAM_ID } from './constants.js';
import {
  assertReviewedDeskCancelOfferInstructions,
  assertReviewedDeskCreateOfferInstructions,
  assertReviewedOfferSigningMessage,
  buildReviewedDeskCancelOffer,
  buildReviewedDeskCreateOffer,
  buildReviewedDeskWorkflowTransaction,
  validateSignedReviewedDeskWorkflowTransaction,
  validateUnsignedReviewedDeskWorkflowTransaction,
} from './offer-workflows.js';
import { deriveSettlementAuthorityPda } from './pda.js';
import {
  canonicalOfferBytes,
  CLUSTER,
  GET_MINT,
  GIVE_MINT_A,
  GIVE_MINT_B,
  key,
  MAKER,
  PROGRAM,
  USDC_MINT,
} from './test-fixtures.js';
import {
  assertClassicApproveCheckedInstruction,
  assertClassicRevokeInstruction,
  createClassicRevokeInstruction,
  decodeClassicApproveCheckedInstruction,
} from './token.js';

const BLOCKHASH = key(80).toBase58();

function createParams(makerStateExists = false) {
  return {
    programId: PROGRAM,
    expectedClusterGenesisHash: CLUSTER,
    canonicalOffer: canonicalOfferBytes(),
    maker: MAKER,
    makerStateExists,
    giveNfts: [
      { source: key(20), mint: GIVE_MINT_A },
      { source: key(21), mint: GIVE_MINT_B },
    ],
    usdc: {
      source: key(22),
      mint: USDC_MINT,
      amountBaseUnits: '9007199254740993',
      decimals: 6,
    },
  } as const;
}

describe('reviewed Desk create/cancel workflows', () => {
  it('binds maker-state init, exact settlement-authority approvals, and signing envelope', async () => {
    const params = createParams();
    const reviewed = await buildReviewedDeskCreateOffer(params);
    expect(reviewed.instructions).toHaveLength(4);
    expect(reviewed.instructions[0]!.programId.equals(PROGRAM)).toBe(true);
    const settlementAuthority = deriveSettlementAuthorityPda(PROGRAM).address;
    for (const [index, instruction] of reviewed.instructions.slice(1).entries()) {
      expect(instruction.keys[2]!.pubkey.equals(settlementAuthority), `approval ${index}`).toBe(
        true,
      );
    }
    expect(decodeClassicApproveCheckedInstruction(reviewed.instructions[1]!)).toEqual({
      amount: 1n,
      decimals: 0,
    });
    expect(decodeClassicApproveCheckedInstruction(reviewed.instructions[3]!)).toEqual({
      amount: 9_007_199_254_740_993n,
      decimals: 6,
    });
    assertClassicApproveCheckedInstruction(reviewed.instructions[1]!, {
      source: key(20),
      mint: GIVE_MINT_A,
      owner: MAKER,
      delegate: settlementAuthority,
      amount: 1n,
      decimals: 0,
    });
    expect(() =>
      assertReviewedOfferSigningMessage(reviewed.offerSigningMessage, reviewed),
    ).not.toThrow();
    const changedMessage = new Uint8Array(reviewed.offerSigningMessage);
    changedMessage[47] = changedMessage[47]! ^ 1;
    expect(() => assertReviewedOfferSigningMessage(changedMessage, reviewed)).toThrowError(
      expect.objectContaining({ code: 'INTENT_MISMATCH' }),
    );
    await expect(
      assertReviewedDeskCreateOfferInstructions(reviewed.instructions, params),
    ).resolves.toBeUndefined();
  });

  it('enforces the Desk MVP maker-NFT policy without changing canonical V1', async () => {
    const cashOnly = encodeCanonicalOffer({
      version: 1,
      chain: 'solana',
      clusterGenesisHash: CLUSTER.toBase58(),
      programId: PROGRAM.toBase58(),
      maker: MAKER.toBase58(),
      taker: null,
      get: [
        {
          type: 'nft',
          mint: GET_MINT.toBase58(),
          tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
          amount: '1',
        },
      ],
      give: [{ type: 'spl_token', mint: USDC_MINT.toBase58(), amountBaseUnits: '1000000' }],
      expiryUnix: '2147483647',
      nonce: '7',
      salt: 'ab'.repeat(32),
    });
    await expect(
      buildReviewedDeskCreateOffer({
        programId: PROGRAM,
        expectedClusterGenesisHash: CLUSTER,
        canonicalOffer: cashOnly,
        maker: MAKER,
        makerStateExists: true,
        giveNfts: [],
        usdc: {
          source: key(22),
          mint: USDC_MINT,
          amountBaseUnits: '1000000',
          decimals: 6,
        },
      }),
    ).rejects.toMatchObject({ code: 'INTENT_MISMATCH' });
  });

  it('builds exact cancel-then-revoke and rejects reordered or changed instructions', async () => {
    const params = {
      programId: PROGRAM,
      expectedClusterGenesisHash: CLUSTER,
      canonicalOffer: canonicalOfferBytes(),
      maker: MAKER,
      revokeSources: [key(20), key(21), key(22)],
    } as const;
    const reviewed = await buildReviewedDeskCancelOffer(params);
    expect(reviewed.instructions).toHaveLength(4);
    expect(reviewed.instructions[0]!.programId.equals(PROGRAM)).toBe(true);
    assertClassicRevokeInstruction(reviewed.instructions[1]!, {
      source: key(20),
      owner: MAKER,
    });
    await expect(
      assertReviewedDeskCancelOfferInstructions(reviewed.instructions, params),
    ).resolves.toBeUndefined();
    await expect(
      assertReviewedDeskCancelOfferInstructions(
        [reviewed.instructions[1]!, reviewed.instructions[0]!, ...reviewed.instructions.slice(2)],
        params,
      ),
    ).rejects.toMatchObject({ code: 'WRONG_PROGRAM' });
    expect(() =>
      assertClassicRevokeInstruction(
        createClassicRevokeInstruction({ source: key(23), owner: MAKER }),
        { source: key(20), owner: MAKER },
      ),
    ).toThrowError(expect.objectContaining({ code: 'WRONG_ACCOUNTS' }));
  });

  it('builds packet-bounded legacy bytes and validates exact unsigned and signed messages', async () => {
    const reviewed = await buildReviewedDeskCreateOffer(createParams(true));
    const workflow = buildReviewedDeskWorkflowTransaction(reviewed, BLOCKHASH);
    expect(workflow.built.wireSize).toBeLessThanOrEqual(1232);
    expect(() =>
      validateUnsignedReviewedDeskWorkflowTransaction(
        workflow.built.serializedTransaction,
        reviewed,
        BLOCKHASH,
      ),
    ).not.toThrow();

    workflow.built.transaction.signatures[0] = new Uint8Array(64).fill(7);
    const signed = workflow.built.transaction.serialize();
    expect(() =>
      validateSignedReviewedDeskWorkflowTransaction(signed, reviewed, BLOCKHASH),
    ).not.toThrow();
    const wrongBlockhash = key(81).toBase58();
    expect(() =>
      validateSignedReviewedDeskWorkflowTransaction(signed, reviewed, wrongBlockhash),
    ).toThrowError(expect.objectContaining({ code: 'INTENT_MISMATCH' }));
  });
});
