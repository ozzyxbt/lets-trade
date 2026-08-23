import { describe, expect, it } from 'vitest';

import { CLASSIC_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from './constants.js';
import {
  buildClassicDelegationInstructions,
  createClassicApproveCheckedInstruction,
  createClassicNftApprovalInstruction,
  decodeClassicApproveCheckedInstruction,
  parseEconomicAmount,
} from './token.js';
import { key, MAKER } from './test-fixtures.js';

describe('classic SPL delegation', () => {
  it('encodes ApproveChecked with an exact u64, including values above MAX_SAFE_INTEGER', () => {
    const instruction = createClassicApproveCheckedInstruction({
      source: key(20),
      mint: key(21),
      owner: MAKER,
      delegate: key(22),
      amount: '9007199254740993',
      decimals: 6,
    });
    expect(instruction.programId.equals(CLASSIC_TOKEN_PROGRAM_ID)).toBe(true);
    expect([...instruction.data]).toEqual([13, 1, 0, 0, 0, 0, 0, 32, 0, 6]);
    expect(decodeClassicApproveCheckedInstruction(instruction)).toEqual({
      amount: 9_007_199_254_740_993n,
      decimals: 6,
    });
  });

  it('encodes NFTs as amount one and decimals zero', () => {
    const instruction = createClassicNftApprovalInstruction({
      source: key(23),
      mint: key(24),
      owner: MAKER,
      delegate: key(25),
    });
    expect(decodeClassicApproveCheckedInstruction(instruction)).toEqual({
      amount: 1n,
      decimals: 0,
    });
  });

  it('never accepts a JavaScript number for an economic amount', () => {
    expect(() => parseEconomicAmount(1 as unknown as bigint)).toThrowError(
      expect.objectContaining({ code: 'INVALID_AMOUNT' }),
    );
    expect(() =>
      createClassicApproveCheckedInstruction({
        source: key(20),
        mint: key(21),
        owner: MAKER,
        delegate: key(22),
        amount: 1 as unknown as bigint,
        decimals: 6,
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_AMOUNT' }));
  });

  it('rejects Token-2022 and duplicate source accounts in V1', () => {
    expect(() =>
      createClassicApproveCheckedInstruction({
        source: key(20),
        mint: key(21),
        owner: MAKER,
        delegate: key(22),
        amount: 1n,
        decimals: 0,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      }),
    ).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_TOKEN_PROGRAM' }));

    expect(() =>
      buildClassicDelegationInstructions({
        owner: MAKER,
        settlementAuthority: key(22),
        legs: [
          { type: 'nft', source: key(20), mint: key(21) },
          {
            type: 'spl_token',
            source: key(20),
            mint: key(23),
            amountBaseUnits: '10',
            decimals: 6,
          },
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'WRONG_ACCOUNTS' }));
  });
});
