import { createHash } from 'node:crypto';

import { base64ToBytes, encodeBase58 } from '@desk/domain';

import {
  ProgramEventDecodeError,
  RawProgramEventSchema,
  type RawProgramEvent,
} from './decoders.js';

type EventPayload = RawProgramEvent['event'];

// Generated from target/idl/desk_settlement.json. The startup assertion below
// also binds every value to Anchor's sha256("event:<Name>")[0..8] convention.
const IDL_EVENT_DISCRIMINATORS = {
  AllowlistEntryUpdated: '01a3cef2026ed40b',
  MakerMinNonceAdvanced: '5af9463060e49457',
  MakerStateInitialized: 'aec2cd5b10172e84',
  OfferCancelledV1: '94d2d19e81320fa6',
  OfferSettledV1: '53f9683d47bba95a',
  ProtocolInitialized: 'ad7aa8fe09764c84',
  ProtocolPauseChanged: '4321eb49477cac6e',
} as const;

for (const [name, expected] of Object.entries(IDL_EVENT_DISCRIMINATORS)) {
  const derived = createHash('sha256').update(`event:${name}`).digest('hex').slice(0, 16);
  if (derived !== expected) throw new Error(`IDL event discriminator mismatch for ${name}`);
}

class EventReader {
  readonly #bytes: Uint8Array;
  #offset = 8;

  public constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  public finish(): void {
    if (this.#offset !== this.#bytes.length) {
      throw new ProgramEventDecodeError('Anchor event contains trailing bytes');
    }
  }

  public bytes(length: number, field: string): Uint8Array {
    if (!Number.isSafeInteger(length) || length < 0 || this.#offset + length > this.#bytes.length) {
      throw new ProgramEventDecodeError(`Anchor event is truncated at ${field}`);
    }
    const value = this.#bytes.slice(this.#offset, this.#offset + length);
    this.#offset += length;
    return value;
  }

  public u8(field: string): number {
    return this.bytes(1, field)[0]!;
  }

  public u16(field: string): number {
    const bytes = this.bytes(2, field);
    return bytes[0]! | (bytes[1]! << 8);
  }

  public u32(field: string): number {
    const bytes = this.bytes(4, field);
    return (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>> 0;
  }

  public u64(field: string): bigint {
    const bytes = this.bytes(8, field);
    let value = 0n;
    for (let index = 7; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[index]!);
    return value;
  }

  public i64(field: string): bigint {
    const unsigned = this.u64(field);
    return unsigned >= 1n << 63n ? unsigned - (1n << 64n) : unsigned;
  }

  public bool(field: string): boolean {
    const value = this.u8(field);
    if (value !== 0 && value !== 1) {
      throw new ProgramEventDecodeError(`Anchor event boolean ${field} is invalid`);
    }
    return value === 1;
  }

  public pubkey(field: string): string {
    return encodeBase58(this.bytes(32, field));
  }

  public pubkeyVector(field: string): readonly string[] {
    const length = this.u32(`${field}.length`);
    if (length > 65_535) throw new ProgramEventDecodeError(`${field} is unreasonably large`);
    return Array.from({ length }, (_, index) => this.pubkey(`${field}[${index}]`));
  }
}

function bytesHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function decodeEventData(encoded: string): EventPayload {
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(encoded);
  } catch {
    throw new ProgramEventDecodeError('Configured program emitted non-canonical base64 event data');
  }
  if (bytes.length < 8 || bytes.length > 12 * 1024) {
    throw new ProgramEventDecodeError('Configured program event data has an invalid size');
  }
  const discriminator = bytesHex(bytes.subarray(0, 8));
  const reader = new EventReader(bytes);
  let event: EventPayload;
  switch (discriminator) {
    case IDL_EVENT_DISCRIMINATORS.AllowlistEntryUpdated: {
      const kind = reader.u8('kind');
      if (kind !== 0 && kind !== 1) {
        throw new ProgramEventDecodeError('AllowlistEntryUpdated kind is invalid');
      }
      event = {
        name: 'AllowlistEntryUpdated',
        kind,
        key: reader.pubkey('key'),
        capabilities: reader.u16('capabilities'),
        active: reader.bool('active'),
        admin: reader.pubkey('admin'),
        accountVerified: false,
      };
      break;
    }
    case IDL_EVENT_DISCRIMINATORS.MakerMinNonceAdvanced:
      event = {
        name: 'MakerMinNonceAdvanced',
        maker: reader.pubkey('maker'),
        previousMinNonce: reader.u64('previous_min_nonce').toString(),
        newMinNonce: reader.u64('new_min_nonce').toString(),
        evidence: null,
      };
      break;
    case IDL_EVENT_DISCRIMINATORS.MakerStateInitialized:
      event = {
        name: 'MakerStateInitialized',
        maker: reader.pubkey('maker'),
        evidence: null,
      };
      break;
    case IDL_EVENT_DISCRIMINATORS.OfferCancelledV1:
      event = {
        name: 'OfferCancelledV1',
        offerHash: bytesHex(reader.bytes(32, 'offer_hash')),
        maker: reader.pubkey('maker'),
        cancelledAt: reader.i64('cancelled_at').toString(),
        evidence: null,
      };
      break;
    case IDL_EVENT_DISCRIMINATORS.OfferSettledV1:
      event = {
        name: 'OfferSettledV1',
        offerHash: bytesHex(reader.bytes(32, 'offer_hash')),
        maker: reader.pubkey('maker'),
        taker: reader.pubkey('taker'),
        getMint: reader.pubkey('get_mint'),
        giveMints: [...reader.pubkeyVector('give_mints')],
        usdcMint: reader.pubkey('usdc_mint'),
        usdcAmount: reader.u64('usdc_amount').toString(),
        feeBps: reader.u16('fee_bps'),
        filledAt: reader.i64('filled_at').toString(),
        evidence: null,
      };
      break;
    case IDL_EVENT_DISCRIMINATORS.ProtocolInitialized:
      event = {
        name: 'ProtocolInitialized',
        admin: reader.pubkey('admin'),
        clusterGenesisHash: encodeBase58(reader.bytes(32, 'cluster_genesis_hash')),
        usdcMint: reader.pubkey('usdc_mint'),
        maxGiveNfts: reader.u16('max_give_nfts'),
        feeBps: reader.u16('fee_bps'),
        configAccountVerified: false,
      };
      break;
    case IDL_EVENT_DISCRIMINATORS.ProtocolPauseChanged:
      event = {
        name: 'ProtocolPauseChanged',
        admin: reader.pubkey('admin'),
        paused: reader.bool('paused'),
        configAccountVerified: false,
      };
      break;
    default:
      throw new ProgramEventDecodeError(
        `Configured program emitted unknown Anchor event discriminator ${discriminator}`,
      );
  }
  reader.finish();
  return event;
}

const INVOKE_PATTERN = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[([1-9][0-9]*)\]$/;
const COMPLETE_PATTERN = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) (?:success|failed:.*)$/;
const DATA_PREFIX = 'Program data: ';

export type DecodeTransactionLogsInput = {
  readonly programId: string;
  readonly txSignature: string;
  readonly slot: string;
  readonly outerProgramIds: readonly string[];
  readonly logMessages: readonly string[];
  readonly observedAt: string;
};

type InvocationFrame = { readonly programId: string; readonly instructionIndex: number };

/** Decodes only data emitted while the configured program is the active invocation. */
export function decodeAnchorEventsFromTransactionLogs(
  input: DecodeTransactionLogsInput,
): readonly RawProgramEvent[] {
  const frames: InvocationFrame[] = [];
  const eventCounts = new Map<number, number>();
  const decoded: RawProgramEvent[] = [];
  let outerInstructionSearchIndex = 0;

  for (const line of input.logMessages) {
    const invoke = INVOKE_PATTERN.exec(line);
    if (invoke !== null) {
      const programId = invoke[1]!;
      const depth = Number.parseInt(invoke[2]!, 10);
      if (depth !== frames.length + 1) {
        throw new ProgramEventDecodeError('Program invocation log stack is malformed');
      }
      let instructionIndex: number;
      if (depth === 1) {
        instructionIndex = input.outerProgramIds.indexOf(programId, outerInstructionSearchIndex);
        if (instructionIndex < 0) {
          throw new ProgramEventDecodeError(
            'Invocation log does not match transaction instructions',
          );
        }
        outerInstructionSearchIndex = instructionIndex + 1;
      } else {
        instructionIndex = frames[0]!.instructionIndex;
      }
      frames.push({ programId, instructionIndex });
      continue;
    }

    const complete = COMPLETE_PATTERN.exec(line);
    if (complete !== null) {
      const frame = frames.pop();
      if (frame === undefined || frame.programId !== complete[1]) {
        throw new ProgramEventDecodeError('Program completion log stack is malformed');
      }
      continue;
    }

    if (!line.startsWith(DATA_PREFIX) || frames.at(-1)?.programId !== input.programId) continue;
    const instructionIndex = frames[0]?.instructionIndex;
    if (instructionIndex === undefined) {
      throw new ProgramEventDecodeError('Anchor event appeared outside a transaction instruction');
    }
    const eventIndex = eventCounts.get(instructionIndex) ?? 0;
    eventCounts.set(instructionIndex, eventIndex + 1);
    decoded.push(
      RawProgramEventSchema.parse({
        programId: input.programId,
        txSignature: input.txSignature,
        instructionIndex,
        eventIndex,
        slot: input.slot,
        commitment: 'finalized',
        observedAt: input.observedAt,
        event: decodeEventData(line.slice(DATA_PREFIX.length)),
      }),
    );
  }

  if (frames.length > 0) {
    throw new ProgramEventDecodeError('Transaction logs ended with an incomplete invocation stack');
  }
  return decoded;
}

export const DESK_SETTLEMENT_IDL_EVENT_DISCRIMINATORS = IDL_EVENT_DISCRIMINATORS;
