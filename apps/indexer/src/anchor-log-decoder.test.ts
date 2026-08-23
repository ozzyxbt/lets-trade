import { bytesToBase64, decodeBase58Bytes, encodeBase58, hexToBytes } from '@desk/domain';
import { describe, expect, it } from 'vitest';

import {
  decodeAnchorEventsFromTransactionLogs,
  DESK_SETTLEMENT_IDL_EVENT_DISCRIMINATORS,
} from './anchor-log-decoder.js';
import { ProgramEventDecodeError } from './decoders.js';

const PROGRAM_ID = encodeBase58(new Uint8Array(32).fill(11));
const OTHER_PROGRAM_ID = encodeBase58(new Uint8Array(32).fill(12));
const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const MAKER = encodeBase58(new Uint8Array(32).fill(13));
const TX_SIGNATURE = encodeBase58(new Uint8Array(64).fill(14));

function makerInitializedEventData(): string {
  const bytes = new Uint8Array(40);
  bytes.set(hexToBytes(DESK_SETTLEMENT_IDL_EVENT_DISCRIMINATORS.MakerStateInitialized), 0);
  bytes.set(decodeBase58Bytes(MAKER, 32), 8);
  return bytesToBase64(bytes);
}

function decode(logMessages: readonly string[]) {
  return decodeAnchorEventsFromTransactionLogs({
    programId: PROGRAM_ID,
    txSignature: TX_SIGNATURE,
    slot: '42',
    outerProgramIds: [SYSTEM_PROGRAM_ID, PROGRAM_ID],
    logMessages,
    observedAt: '2026-08-24T00:00:00.000Z',
  });
}

describe('Anchor transaction log decoder', () => {
  it('decodes only events emitted by the active configured-program frame', () => {
    const eventData = makerInitializedEventData();
    expect(
      decode([
        `Program ${PROGRAM_ID} invoke [1]`,
        `Program ${OTHER_PROGRAM_ID} invoke [2]`,
        `Program data: ${eventData}`,
        `Program ${OTHER_PROGRAM_ID} success`,
        `Program data: ${eventData}`,
        `Program ${PROGRAM_ID} success`,
      ]),
    ).toEqual([
      {
        programId: PROGRAM_ID,
        txSignature: TX_SIGNATURE,
        instructionIndex: 1,
        eventIndex: 0,
        slot: '42',
        commitment: 'finalized',
        observedAt: '2026-08-24T00:00:00.000Z',
        event: { name: 'MakerStateInitialized', maker: MAKER, evidence: null },
      },
    ]);
  });

  it('rejects malformed invocation stacks without returning partial events', () => {
    const eventData = makerInitializedEventData();
    expect(() =>
      decode([
        `Program ${PROGRAM_ID} invoke [1]`,
        `Program data: ${eventData}`,
        `Program ${OTHER_PROGRAM_ID} success`,
      ]),
    ).toThrow(ProgramEventDecodeError);
    expect(() =>
      decode([`Program ${PROGRAM_ID} invoke [1]`, `Program data: ${eventData}`]),
    ).toThrow('incomplete invocation stack');
  });

  it('rejects non-canonical, truncated, and unknown Anchor event data', () => {
    expect(() =>
      decode([
        `Program ${PROGRAM_ID} invoke [1]`,
        'Program data: not-base64',
        `Program ${PROGRAM_ID} success`,
      ]),
    ).toThrow('non-canonical base64');
    expect(() =>
      decode([
        `Program ${PROGRAM_ID} invoke [1]`,
        `Program data: ${bytesToBase64(new Uint8Array(7))}`,
        `Program ${PROGRAM_ID} success`,
      ]),
    ).toThrow('invalid size');
    expect(() =>
      decode([
        `Program ${PROGRAM_ID} invoke [1]`,
        `Program data: ${bytesToBase64(new Uint8Array(8).fill(255))}`,
        `Program ${PROGRAM_ID} success`,
      ]),
    ).toThrow('unknown Anchor event discriminator');
  });
});
