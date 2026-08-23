import { createHash } from 'node:crypto';

import { base64ToBytes, decodeBase58Bytes, encodeBase58, hexToBytes } from '@desk/domain';
import { PublicKey } from '@solana/web3.js';

import { ProgramEventDecodeError, type RawProgramEvent } from './decoders.js';

export type FinalizedRawAccount = {
  readonly owner: string;
  readonly executable: boolean;
  readonly dataBase64: string;
};

export type FinalizedAccountBatch = {
  readonly slot: string;
  readonly accounts: ReadonlyMap<string, FinalizedRawAccount | null>;
};

export type FinalizedAccountFetcher = (
  addresses: readonly string[],
  minContextSlot: string,
) => Promise<FinalizedAccountBatch>;

type EvidenceRequirement = {
  readonly address: string;
  readonly bump: number;
  readonly event: RawProgramEvent;
};

class AccountReader {
  readonly #bytes: Uint8Array;
  #offset = 8;

  public constructor(account: FinalizedRawAccount, programId: string, accountName: string) {
    if (account.executable || account.owner !== programId) {
      throw new ProgramEventDecodeError(`${accountName} evidence has the wrong owner`);
    }
    const bytes = base64ToBytes(account.dataBase64);
    const discriminator = createHash('sha256')
      .update(`account:${accountName}`)
      .digest()
      .subarray(0, 8);
    if (bytes.length < 8 || !Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from(discriminator))) {
      throw new ProgramEventDecodeError(`${accountName} evidence has the wrong discriminator`);
    }
    this.#bytes = bytes;
  }

  public finish(): void {
    if (this.#offset !== this.#bytes.length) {
      throw new ProgramEventDecodeError('Evidence account has an unexpected serialized size');
    }
  }

  public bytes(length: number, field: string): Uint8Array {
    if (this.#offset + length > this.#bytes.length) {
      throw new ProgramEventDecodeError(`Evidence account is truncated at ${field}`);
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

  public u64(field: string): bigint {
    const bytes = this.bytes(8, field);
    let value = 0n;
    for (let index = 7; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[index]!);
    return value;
  }

  public i64(field: string): bigint {
    const value = this.u64(field);
    return value >= 1n << 63n ? value - (1n << 64n) : value;
  }

  public bool(field: string): boolean {
    const value = this.u8(field);
    if (value !== 0 && value !== 1) {
      throw new ProgramEventDecodeError(`Evidence boolean ${field} is invalid`);
    }
    return value === 1;
  }

  public pubkey(field: string): string {
    return encodeBase58(this.bytes(32, field));
  }
}

function derivePda(
  program: PublicKey,
  seeds: readonly Uint8Array[],
): { readonly address: string; readonly bump: number } {
  const [address, bump] = PublicKey.findProgramAddressSync(
    seeds.map((seed) => Buffer.from(seed)),
    program,
  );
  return { address: address.toBase58(), bump };
}

function requirementForEvent(event: RawProgramEvent, program: PublicKey): EvidenceRequirement {
  switch (event.event.name) {
    case 'OfferSettledV1': {
      const pda = derivePda(program, [Buffer.from('fill'), hexToBytes(event.event.offerHash)]);
      return { ...pda, event };
    }
    case 'OfferCancelledV1': {
      const pda = derivePda(program, [
        Buffer.from('cancel'),
        decodeBase58Bytes(event.event.maker, 32),
        hexToBytes(event.event.offerHash),
      ]);
      return { ...pda, event };
    }
    case 'MakerStateInitialized':
    case 'MakerMinNonceAdvanced': {
      const pda = derivePda(program, [
        Buffer.from('maker'),
        decodeBase58Bytes(event.event.maker, 32),
      ]);
      return { ...pda, event };
    }
    case 'AllowlistEntryUpdated': {
      const pda = derivePda(program, [
        Buffer.from('allow'),
        Uint8Array.of(event.event.kind),
        decodeBase58Bytes(event.event.key, 32),
      ]);
      return { ...pda, event };
    }
    case 'ProtocolInitialized':
    case 'ProtocolPauseChanged': {
      const pda = derivePda(program, [Buffer.from('config')]);
      return { ...pda, event };
    }
  }
}

function requiredAccount(
  batch: FinalizedAccountBatch,
  requirement: EvidenceRequirement,
): FinalizedRawAccount {
  const account = batch.accounts.get(requirement.address);
  if (account === null || account === undefined) {
    throw new ProgramEventDecodeError('Finalized event evidence account is missing');
  }
  return account;
}

function verifyEvent(
  requirement: EvidenceRequirement,
  batch: FinalizedAccountBatch,
  programId: string,
): RawProgramEvent {
  const event = requirement.event;
  const account = requiredAccount(batch, requirement);
  switch (event.event.name) {
    case 'OfferSettledV1': {
      const reader = new AccountReader(account, programId, 'FillReceipt');
      const offerHash = Buffer.from(reader.bytes(32, 'offer_hash')).toString('hex');
      const maker = reader.pubkey('maker');
      const taker = reader.pubkey('taker');
      const getMint = reader.pubkey('get_mint');
      const giveNftCount = reader.u16('give_nft_count');
      const usdcMint = reader.pubkey('usdc_mint');
      const usdcAmount = reader.u64('usdc_amount').toString();
      const filledAt = reader.i64('filled_at').toString();
      const bump = reader.u8('bump');
      reader.finish();
      const matches =
        offerHash === event.event.offerHash &&
        maker === event.event.maker &&
        taker === event.event.taker &&
        getMint === event.event.getMint &&
        giveNftCount === event.event.giveMints.length &&
        usdcMint === event.event.usdcMint &&
        usdcAmount === event.event.usdcAmount &&
        filledAt === event.event.filledAt &&
        bump === requirement.bump;
      if (!matches) throw new ProgramEventDecodeError('FillReceipt does not match its event');
      return {
        ...event,
        event: {
          ...event.event,
          evidence: {
            accountType: 'fill_receipt',
            offerHash: event.event.offerHash,
            verifiedOwnerProgram: programId,
            verified: true,
          },
        },
      };
    }
    case 'OfferCancelledV1': {
      const reader = new AccountReader(account, programId, 'CancelReceipt');
      const maker = reader.pubkey('maker');
      const offerHash = Buffer.from(reader.bytes(32, 'offer_hash')).toString('hex');
      const cancelledAt = reader.i64('cancelled_at').toString();
      const bump = reader.u8('bump');
      reader.finish();
      const matches =
        maker === event.event.maker &&
        offerHash === event.event.offerHash &&
        cancelledAt === event.event.cancelledAt &&
        bump === requirement.bump;
      if (!matches) throw new ProgramEventDecodeError('CancelReceipt does not match its event');
      return {
        ...event,
        event: {
          ...event.event,
          evidence: {
            accountType: 'cancel_receipt',
            offerHash: event.event.offerHash,
            verifiedOwnerProgram: programId,
            verified: true,
          },
        },
      };
    }
    case 'MakerStateInitialized':
    case 'MakerMinNonceAdvanced': {
      const reader = new AccountReader(account, programId, 'MakerState');
      const maker = reader.pubkey('maker');
      const minNonce = reader.u64('min_nonce').toString();
      const bump = reader.u8('bump');
      reader.finish();
      if (maker !== event.event.maker || bump !== requirement.bump) {
        throw new ProgramEventDecodeError('MakerState does not match its event PDA');
      }
      return {
        ...event,
        event: {
          ...event.event,
          evidence: {
            accountType: 'maker_state',
            maker,
            minNonce,
            verifiedOwnerProgram: programId,
            verified: true,
          },
        },
      };
    }
    case 'AllowlistEntryUpdated': {
      const reader = new AccountReader(account, programId, 'AllowlistEntry');
      const kind = reader.u8('kind');
      const key = reader.pubkey('key');
      const active = reader.bool('active');
      const capabilities = reader.u16('capabilities');
      const admin = reader.pubkey('added_by');
      const bump = reader.u8('bump');
      reader.finish();
      const accountVerified =
        kind === event.event.kind &&
        key === event.event.key &&
        active === event.event.active &&
        capabilities === event.event.capabilities &&
        admin === event.event.admin &&
        bump === requirement.bump;
      return { ...event, event: { ...event.event, accountVerified } };
    }
    case 'ProtocolInitialized':
    case 'ProtocolPauseChanged': {
      const reader = new AccountReader(account, programId, 'ProtocolConfig');
      const admin = reader.pubkey('admin');
      const paused = reader.bool('paused');
      const feeBps = reader.u16('fee_bps');
      const usdcMint = reader.pubkey('usdc_mint');
      const clusterGenesisHash = encodeBase58(reader.bytes(32, 'cluster_genesis_hash'));
      reader.pubkey('allowed_token_programs[0]');
      reader.pubkey('allowed_token_programs[1]');
      reader.u8('allowed_token_program_count');
      const maxGiveNfts = reader.u16('max_give_nfts');
      const bump = reader.u8('bump');
      reader.finish();
      const configAccountVerified =
        bump === requirement.bump &&
        admin === event.event.admin &&
        (event.event.name === 'ProtocolInitialized'
          ? clusterGenesisHash === event.event.clusterGenesisHash &&
            usdcMint === event.event.usdcMint &&
            maxGiveNfts === event.event.maxGiveNfts &&
            feeBps === event.event.feeBps
          : paused === event.event.paused);
      return { ...event, event: { ...event.event, configAccountVerified } };
    }
  }
}

/** Adds finalized account evidence; no event is marked verified from logs alone. */
export async function attachFinalizedAccountEvidence(
  events: readonly RawProgramEvent[],
  programId: string,
  fetchAccounts: FinalizedAccountFetcher,
): Promise<readonly RawProgramEvent[]> {
  if (events.length === 0) return [];
  const program = new PublicKey(programId);
  const requirements = events.map((event) => requirementForEvent(event, program));
  const addresses = [...new Set(requirements.map(({ address }) => address))];
  const minContextSlot = events.reduce(
    (maximum, event) => (BigInt(event.slot) > BigInt(maximum) ? event.slot : maximum),
    '0',
  );
  const batch = await fetchAccounts(addresses, minContextSlot);
  if (BigInt(batch.slot) < BigInt(minContextSlot)) {
    throw new ProgramEventDecodeError('Evidence response is older than the event page');
  }
  return requirements.map((requirement) => verifyEvent(requirement, batch, programId));
}
