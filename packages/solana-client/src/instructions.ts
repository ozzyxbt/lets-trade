import {
  bytesEqual,
  decodeCanonicalOffer,
  encodeCanonicalOffer,
  hashCanonicalOffer,
  type CanonicalOffer,
  type CanonicalOfferInput,
} from '@desk/domain';
import {
  ComputeBudgetInstruction,
  SystemProgram,
  TransactionInstruction,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  type AccountMeta,
  type PublicKey,
  type PublicKeyInitData,
} from '@solana/web3.js';

import {
  BorshReader,
  BorshWriter,
  hasInstructionDiscriminator,
  SETTLEMENT_INSTRUCTION_DISCRIMINATORS,
} from './anchor.js';
import {
  AllowlistKind,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  CLASSIC_TOKEN_PROGRAM_ID,
  ComputeBudgetProgram,
  Ed25519Program,
} from './constants.js';
import {
  assertOfferSignatureVerification,
  createOfferSignatureEnvelope,
  createOfferSignatureVerificationInstruction,
  decodeOfferSignatureEnvelope,
  decodeOfferSignatureVerificationInstruction,
} from './ed25519.js';
import { SolanaClientError } from './errors.js';
import {
  deriveAllowlistEntryPda,
  deriveCancelReceiptPda,
  deriveFillReceiptPda,
  deriveMakerStatePda,
  deriveMetadataPda,
  deriveProgramDataPda,
  deriveProtocolConfigPda,
  deriveSettlementAuthorityPda,
  toPublicKey,
} from './pda.js';
import { deriveAssociatedTokenAddress, parseEconomicAmount } from './token.js';

export const ALLOWLIST_CAPABILITIES = {
  classicSplSettlement: 1 << 0,
  token2022Settlement: 1 << 1,
} as const;

const KNOWN_ALLOWLIST_CAPABILITIES =
  ALLOWLIST_CAPABILITIES.classicSplSettlement | ALLOWLIST_CAPABILITIES.token2022Settlement;

type BaseBuilderParams = Readonly<{
  programId: PublicKeyInitData;
}>;

function readonly(pubkey: PublicKeyInitData, field: string): AccountMeta {
  return { pubkey: toPublicKey(pubkey, field), isSigner: false, isWritable: false };
}

function writable(pubkey: PublicKeyInitData, field: string): AccountMeta {
  return { pubkey: toPublicKey(pubkey, field), isSigner: false, isWritable: true };
}

function signer(pubkey: PublicKeyInitData, field: string, isWritable: boolean): AccountMeta {
  return { pubkey: toPublicKey(pubkey, field), isSigner: true, isWritable };
}

function fixedBytes(value: Uint8Array, length: number, field: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new SolanaClientError(
      field === 'signature' ? 'INVALID_SIGNATURE' : 'INTENT_MISMATCH',
      `${field} must contain exactly ${length} bytes.`,
    );
  }
  return value;
}

function createProgramInstruction(
  programId: PublicKeyInitData,
  keys: AccountMeta[],
  data: Uint8Array,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: toPublicKey(programId, 'programId'),
    keys,
    data: data as TransactionInstruction['data'],
  });
}

export function createInitializeConfigInstruction(
  params: BaseBuilderParams &
    Readonly<{
      admin: PublicKeyInitData;
      clusterGenesisHash: Uint8Array;
      usdcMint: PublicKeyInitData;
      maxGiveNfts: number;
    }>,
): TransactionInstruction {
  if (
    !Number.isInteger(params.maxGiveNfts) ||
    params.maxGiveNfts <= 0 ||
    params.maxGiveNfts > 0xffff
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'maxGiveNfts must be a positive u16.');
  }
  const config = deriveProtocolConfigPda(params.programId).address;
  const data = new BorshWriter()
    .writeBytes(SETTLEMENT_INSTRUCTION_DISCRIMINATORS.initializeConfig)
    .writeBytes(fixedBytes(params.clusterGenesisHash, 32, 'clusterGenesisHash'))
    .writeBytes(toPublicKey(params.usdcMint, 'usdcMint').toBytes())
    .writeU16(params.maxGiveNfts)
    .finish();
  return createProgramInstruction(
    params.programId,
    [
      writable(config, 'config'),
      signer(params.admin, 'admin', true),
      readonly(params.programId, 'program'),
      readonly(deriveProgramDataPda(params.programId).address, 'programData'),
      readonly(SystemProgram.programId, 'systemProgram'),
    ],
    data,
  );
}

export function createSetPauseInstruction(
  params: BaseBuilderParams & Readonly<{ admin: PublicKeyInitData; paused: boolean }>,
): TransactionInstruction {
  return createProgramInstruction(
    params.programId,
    [
      writable(deriveProtocolConfigPda(params.programId).address, 'config'),
      signer(params.admin, 'admin', false),
    ],
    new BorshWriter()
      .writeBytes(SETTLEMENT_INSTRUCTION_DISCRIMINATORS.setPause)
      .writeBool(params.paused)
      .finish(),
  );
}

export function createUpsertAllowlistInstruction(
  params: BaseBuilderParams &
    Readonly<{
      admin: PublicKeyInitData;
      kind: AllowlistKind;
      key: PublicKeyInitData;
      capabilities: number;
      active: boolean;
    }>,
): TransactionInstruction {
  if (params.kind !== AllowlistKind.VerifiedCollection && params.kind !== AllowlistKind.Mint) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Unsupported allowlist kind.');
  }
  if (
    !Number.isInteger(params.capabilities) ||
    params.capabilities < 0 ||
    params.capabilities > 0xffff ||
    (params.capabilities & ~KNOWN_ALLOWLIST_CAPABILITIES) !== 0
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Allowlist capabilities contain unknown bits.');
  }
  const key = toPublicKey(params.key, 'allowlist key');
  const data = new BorshWriter()
    .writeBytes(SETTLEMENT_INSTRUCTION_DISCRIMINATORS.upsertAllowlist)
    .writeU8(params.kind)
    .writeBytes(key.toBytes())
    .writeU16(params.capabilities)
    .writeBool(params.active)
    .finish();
  return createProgramInstruction(
    params.programId,
    [
      readonly(deriveProtocolConfigPda(params.programId).address, 'config'),
      signer(params.admin, 'admin', true),
      writable(deriveAllowlistEntryPda(params.programId, params.kind, key).address, 'allowlist'),
      readonly(SystemProgram.programId, 'systemProgram'),
    ],
    data,
  );
}

export function createInitMakerStateInstruction(
  params: BaseBuilderParams & Readonly<{ maker: PublicKeyInitData }>,
): TransactionInstruction {
  return createProgramInstruction(
    params.programId,
    [
      writable(deriveMakerStatePda(params.programId, params.maker).address, 'makerState'),
      signer(params.maker, 'maker', true),
      readonly(SystemProgram.programId, 'systemProgram'),
    ],
    SETTLEMENT_INSTRUCTION_DISCRIMINATORS.initMakerState,
  );
}

export function createAdvanceMinNonceInstruction(
  params: BaseBuilderParams & Readonly<{ maker: PublicKeyInitData; newMinNonce: bigint | string }>,
): TransactionInstruction {
  const newMinNonce = parseEconomicAmount(params.newMinNonce, 'newMinNonce');
  return createProgramInstruction(
    params.programId,
    [
      writable(deriveMakerStatePda(params.programId, params.maker).address, 'makerState'),
      signer(params.maker, 'maker', false),
    ],
    new BorshWriter()
      .writeBytes(SETTLEMENT_INSTRUCTION_DISCRIMINATORS.advanceMinNonce)
      .writeU64(newMinNonce)
      .finish(),
  );
}

export function createCancelOfferInstruction(
  params: BaseBuilderParams & Readonly<{ maker: PublicKeyInitData; offerHash: Uint8Array }>,
): TransactionInstruction {
  const offerHash = fixedBytes(params.offerHash, 32, 'offerHash');
  return createProgramInstruction(
    params.programId,
    [
      signer(params.maker, 'maker', true),
      writable(
        deriveCancelReceiptPda(params.programId, params.maker, offerHash).address,
        'cancelReceipt',
      ),
      readonly(SystemProgram.programId, 'systemProgram'),
    ],
    new BorshWriter()
      .writeBytes(SETTLEMENT_INSTRUCTION_DISCRIMINATORS.cancelOffer)
      .writeBytes(offerHash)
      .finish(),
  );
}

export type AllowlistSelection = Readonly<{
  kind: AllowlistKind;
  key: PublicKeyInitData;
}>;

export type NftSettlementAccounts = Readonly<{
  source: PublicKeyInitData;
  destination: PublicKeyInitData;
  mint: PublicKeyInitData;
  metadata?: PublicKeyInitData;
  allowlist: AllowlistSelection;
}>;

export type UsdcSettlementAccounts = Readonly<{
  source: PublicKeyInitData;
  destination: PublicKeyInitData;
  mint: PublicKeyInitData;
}>;

export type FillOfferAccounts = Readonly<{
  taker: PublicKeyInitData;
  getNft: NftSettlementAccounts;
  giveNfts: readonly NftSettlementAccounts[];
  usdc?: UsdcSettlementAccounts;
}>;

function assertClassicNftLeg(
  mint: string,
  tokenProgram: string,
  accounts: NftSettlementAccounts,
  label: string,
): void {
  if (!toPublicKey(tokenProgram, `${label} token program`).equals(CLASSIC_TOKEN_PROGRAM_ID)) {
    throw new SolanaClientError(
      'UNSUPPORTED_TOKEN_PROGRAM',
      `${label} is not a classic SPL Token NFT.`,
    );
  }
  const accountMint = toPublicKey(accounts.mint, `${label} mint`);
  if (!accountMint.equals(toPublicKey(mint, `${label} canonical mint`))) {
    throw new SolanaClientError('WRONG_ACCOUNTS', `${label} mint does not match the offer.`);
  }
  const allowlistKey = toPublicKey(accounts.allowlist.key, `${label} allowlist key`);
  if (accounts.allowlist.kind === AllowlistKind.Mint && !allowlistKey.equals(accountMint)) {
    throw new SolanaClientError(
      'WRONG_ACCOUNTS',
      `${label} per-mint allowlist key does not match its mint.`,
    );
  }
}

function appendNftAccounts(
  keys: AccountMeta[],
  programId: PublicKeyInitData,
  accounts: NftSettlementAccounts,
  label: string,
): void {
  const mint = toPublicKey(accounts.mint, `${label} mint`);
  const metadata =
    accounts.metadata === undefined
      ? deriveMetadataPda(mint).address
      : toPublicKey(accounts.metadata, `${label} metadata`);
  const expectedMetadata = deriveMetadataPda(mint).address;
  if (!metadata.equals(expectedMetadata)) {
    throw new SolanaClientError('WRONG_ACCOUNTS', `${label} metadata PDA is not canonical.`);
  }
  keys.push(
    writable(accounts.source, `${label} source`),
    writable(accounts.destination, `${label} destination`),
    readonly(mint, `${label} mint`),
    readonly(metadata, `${label} metadata`),
    readonly(
      deriveAllowlistEntryPda(programId, accounts.allowlist.kind, accounts.allowlist.key).address,
      `${label} allowlist entry`,
    ),
  );
}

function assertUniqueEconomicAccounts(keys: readonly AccountMeta[]): void {
  const seenWritable = new Set<string>();
  for (const key of keys) {
    if (!key.isWritable) continue;
    const address = key.pubkey.toBase58();
    if (seenWritable.has(address)) {
      throw new SolanaClientError(
        'WRONG_ACCOUNTS',
        'Writable accounts cannot alias across economic roles.',
      );
    }
    seenWritable.add(address);
  }
  for (const key of keys) {
    if (key.isWritable) continue;
    if (seenWritable.has(key.pubkey.toBase58())) {
      throw new SolanaClientError(
        'WRONG_ACCOUNTS',
        'A writable economic account cannot alias a read-only role.',
      );
    }
  }
}

function assertExactAccountMeta(
  actual: AccountMeta | undefined,
  expected: AccountMeta,
  label: string,
): void {
  if (
    actual === undefined ||
    !actual.pubkey.equals(expected.pubkey) ||
    actual.isSigner !== expected.isSigner ||
    actual.isWritable !== expected.isWritable
  ) {
    throw new SolanaClientError('WRONG_ACCOUNTS', `fill_offer ${label} account is not canonical.`);
  }
}

function assertCanonicalDestination(
  destination: PublicKeyInitData,
  owner: PublicKeyInitData,
  mint: PublicKeyInitData,
  label: string,
): void {
  const expected = deriveAssociatedTokenAddress({ owner, mint });
  if (!toPublicKey(destination, `${label} destination`).equals(expected)) {
    throw new SolanaClientError(
      'WRONG_ACCOUNTS',
      `${label} destination is not the canonical associated token account.`,
    );
  }
}

function validateCanonicalDomain(
  canonicalOffer: Uint8Array,
  programId: PublicKey,
  expectedClusterGenesisHash: PublicKeyInitData,
): CanonicalOffer {
  const offer = decodeCanonicalOffer(canonicalOffer);
  if (!programId.equals(toPublicKey(offer.programId, 'offer programId'))) {
    throw new SolanaClientError('DOMAIN_MISMATCH', 'Offer program id does not match the builder.');
  }
  if (
    !toPublicKey(expectedClusterGenesisHash, 'expected cluster genesis hash').equals(
      toPublicKey(offer.clusterGenesisHash, 'offer cluster genesis hash'),
    )
  ) {
    throw new SolanaClientError(
      'DOMAIN_MISMATCH',
      'Offer cluster genesis hash does not match the selected cluster.',
    );
  }
  return offer;
}

export type CreateFillOfferInstructionParams = BaseBuilderParams &
  Readonly<{
    expectedClusterGenesisHash: PublicKeyInitData;
    canonicalOffer: Uint8Array;
    accounts: FillOfferAccounts;
  }>;

export type BuildAtomicFillInstructionSequenceParams = CreateFillOfferInstructionParams &
  Readonly<{
    makerSignature: Uint8Array;
    computeBudgetInstructions?: readonly TransactionInstruction[];
    ataInstructions?: readonly TransactionInstruction[];
  }>;

export async function createFillOfferInstruction(
  params: CreateFillOfferInstructionParams,
): Promise<TransactionInstruction> {
  const programId = toPublicKey(params.programId, 'programId');
  const canonicalOffer = new Uint8Array(params.canonicalOffer);
  if (canonicalOffer.length === 0 || canonicalOffer.length > 0xffff) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Canonical offer length must fit the required Ed25519 u16 field.',
    );
  }
  const offer = validateCanonicalDomain(
    canonicalOffer,
    programId,
    params.expectedClusterGenesisHash,
  );
  const maker = toPublicKey(offer.maker, 'maker');
  const taker = toPublicKey(params.accounts.taker, 'taker');
  if (offer.taker !== null && !taker.equals(toPublicKey(offer.taker, 'offer taker'))) {
    throw new SolanaClientError('OWNER_MISMATCH', 'This offer is restricted to another taker.');
  }

  assertClassicNftLeg(
    offer.get[0].mint,
    offer.get[0].tokenProgram,
    params.accounts.getNft,
    'get NFT',
  );
  assertCanonicalDestination(
    params.accounts.getNft.destination,
    maker,
    offer.get[0].mint,
    'get NFT',
  );
  const giveNfts = offer.give.filter((leg) => leg.type === 'nft');
  if (giveNfts.length !== params.accounts.giveNfts.length) {
    throw new SolanaClientError(
      'WRONG_ACCOUNTS',
      'Give NFT account count does not match the offer.',
    );
  }
  for (let index = 0; index < giveNfts.length; index += 1) {
    const leg = giveNfts[index]!;
    assertClassicNftLeg(
      leg.mint,
      leg.tokenProgram,
      params.accounts.giveNfts[index]!,
      `give NFT ${index}`,
    );
    assertCanonicalDestination(
      params.accounts.giveNfts[index]!.destination,
      taker,
      leg.mint,
      `give NFT ${index}`,
    );
  }

  const usdcLeg = offer.give.find((leg) => leg.type === 'spl_token');
  if ((usdcLeg === undefined) !== (params.accounts.usdc === undefined)) {
    throw new SolanaClientError('WRONG_ACCOUNTS', 'USDC accounts do not match the offer.');
  }
  if (
    usdcLeg !== undefined &&
    params.accounts.usdc !== undefined &&
    !toPublicKey(params.accounts.usdc.mint, 'USDC mint').equals(
      toPublicKey(usdcLeg.mint, 'offer USDC mint'),
    )
  ) {
    throw new SolanaClientError('WRONG_ACCOUNTS', 'USDC mint does not match the offer.');
  }
  if (usdcLeg !== undefined && params.accounts.usdc !== undefined) {
    assertCanonicalDestination(params.accounts.usdc.destination, taker, usdcLeg.mint, 'USDC');
  }

  const offerHash = await hashCanonicalOffer(offer);
  const keys: AccountMeta[] = [
    readonly(deriveProtocolConfigPda(programId).address, 'config'),
    signer(taker, 'taker', true),
    readonly(maker, 'maker'),
    readonly(deriveMakerStatePda(programId, maker).address, 'makerState'),
    readonly(deriveSettlementAuthorityPda(programId).address, 'settlementAuthority'),
    writable(deriveFillReceiptPda(programId, offerHash).address, 'fillReceipt'),
    readonly(deriveCancelReceiptPda(programId, maker, offerHash).address, 'cancelReceipt'),
    readonly(SYSVAR_INSTRUCTIONS_PUBKEY, 'instructions sysvar'),
    readonly(SYSVAR_CLOCK_PUBKEY, 'clock sysvar'),
    readonly(CLASSIC_TOKEN_PROGRAM_ID, 'token program'),
    readonly(SystemProgram.programId, 'system program'),
  ];
  appendNftAccounts(keys, programId, params.accounts.getNft, 'get NFT');
  for (let index = 0; index < params.accounts.giveNfts.length; index += 1) {
    appendNftAccounts(keys, programId, params.accounts.giveNfts[index]!, `give NFT ${index}`);
  }
  if (params.accounts.usdc !== undefined) {
    keys.push(
      writable(params.accounts.usdc.source, 'USDC source'),
      writable(params.accounts.usdc.destination, 'USDC destination'),
      readonly(params.accounts.usdc.mint, 'USDC mint'),
    );
  }
  assertUniqueEconomicAccounts(keys);

  const data = new BorshWriter()
    .writeBytes(SETTLEMENT_INSTRUCTION_DISCRIMINATORS.fillOffer)
    .writeVec(canonicalOffer)
    .finish();
  return createProgramInstruction(programId, keys, data);
}

export function decodeFillOfferInstructionData(data: Uint8Array): Readonly<{
  canonicalOffer: Uint8Array;
}> {
  if (!hasInstructionDiscriminator(data, SETTLEMENT_INSTRUCTION_DISCRIMINATORS.fillOffer)) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Expected a fill_offer instruction.');
  }
  const reader = new BorshReader(data.subarray(8));
  const canonicalOffer = reader.readVec('canonical offer');
  reader.assertFinished();
  decodeCanonicalOffer(canonicalOffer);
  return { canonicalOffer };
}

export async function buildAtomicFillInstructionSequence(
  params: BuildAtomicFillInstructionSequenceParams,
): Promise<TransactionInstruction[]> {
  const compute = [...(params.computeBudgetInstructions ?? [])];
  const atas = [...(params.ataInstructions ?? [])];
  for (const instruction of compute) {
    if (!instruction.programId.equals(ComputeBudgetProgram.programId)) {
      throw new SolanaClientError(
        'WRONG_INSTRUCTION_ORDER',
        'Compute-budget prelude contains a non-compute instruction.',
      );
    }
  }
  const validDestinations = new Set([
    toPublicKey(params.accounts.getNft.destination, 'get NFT destination').toBase58(),
    ...params.accounts.giveNfts.map((accounts) =>
      toPublicKey(accounts.destination, 'give NFT destination').toBase58(),
    ),
    ...(params.accounts.usdc === undefined
      ? []
      : [toPublicKey(params.accounts.usdc.destination, 'USDC destination').toBase58()]),
  ]);
  const seenAtas = new Set<string>();
  for (const instruction of atas) {
    if (!instruction.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      throw new SolanaClientError(
        'WRONG_INSTRUCTION_ORDER',
        'ATA prelude contains a non-associated-token instruction.',
      );
    }
    if (
      instruction.data.length !== 1 ||
      instruction.data[0] !== 1 ||
      instruction.keys.length !== 6
    ) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'ATA prelude must use the canonical idempotent-create layout.',
      );
    }
    const [payer, associatedToken, owner, mint, systemProgram, tokenProgram] = instruction.keys;
    if (
      payer === undefined ||
      associatedToken === undefined ||
      owner === undefined ||
      mint === undefined ||
      systemProgram === undefined ||
      tokenProgram === undefined ||
      !payer.pubkey.equals(toPublicKey(params.accounts.taker, 'taker')) ||
      !payer.isSigner ||
      !payer.isWritable ||
      !associatedToken.isWritable ||
      owner.isSigner ||
      owner.isWritable ||
      mint.isSigner ||
      mint.isWritable ||
      !systemProgram.pubkey.equals(SystemProgram.programId) ||
      !tokenProgram.pubkey.equals(CLASSIC_TOKEN_PROGRAM_ID) ||
      !associatedToken.pubkey.equals(
        deriveAssociatedTokenAddress({ owner: owner.pubkey, mint: mint.pubkey }),
      )
    ) {
      throw new SolanaClientError('WRONG_ACCOUNTS', 'ATA prelude accounts are not canonical.');
    }
    const associatedTokenAddress = associatedToken.pubkey.toBase58();
    if (!validDestinations.has(associatedTokenAddress)) {
      throw new SolanaClientError(
        'WRONG_ACCOUNTS',
        'ATA prelude creates an account outside the reviewed settlement destinations.',
      );
    }
    if (seenAtas.has(associatedTokenAddress)) {
      throw new SolanaClientError('WRONG_ACCOUNTS', 'ATA prelude contains a duplicate account.');
    }
    seenAtas.add(associatedTokenAddress);
  }
  const offer = validateCanonicalDomain(
    params.canonicalOffer,
    toPublicKey(params.programId, 'programId'),
    params.expectedClusterGenesisHash,
  );
  const offerHash = await hashCanonicalOffer(offer);
  const ed25519Instruction = createOfferSignatureVerificationInstruction({
    maker: offer.maker,
    offerHash,
    signature: params.makerSignature,
  });
  const fillInstruction = await createFillOfferInstruction(params);
  const instructions = [...compute, ...atas, ed25519Instruction, fillInstruction];
  await assertAtomicFillInstructionSequence(instructions, {
    programId: params.programId,
    payer: params.accounts.taker,
    canonicalOffer: params.canonicalOffer,
    makerSignature: params.makerSignature,
  });
  return instructions;
}

export async function assertAtomicFillInstructionSequence(
  instructions: readonly TransactionInstruction[],
  expected: Readonly<{
    programId: PublicKeyInitData;
    payer: PublicKeyInitData;
    canonicalOffer: Uint8Array;
    makerSignature: Uint8Array;
  }>,
): Promise<void> {
  if (instructions.length < 2) {
    throw new SolanaClientError('WRONG_INSTRUCTION_ORDER', 'Fill transaction is incomplete.');
  }
  const fillIndex = instructions.length - 1;
  const ed25519Index = fillIndex - 1;
  const fill = instructions[fillIndex]!;
  const verification = instructions[ed25519Index]!;
  const programId = toPublicKey(expected.programId, 'programId');
  if (!fill.programId.equals(programId)) {
    throw new SolanaClientError('WRONG_PROGRAM', 'The final instruction is not desk_settlement.');
  }
  if (!verification.programId.equals(Ed25519Program.programId)) {
    throw new SolanaClientError(
      'WRONG_INSTRUCTION_ORDER',
      'Ed25519 verification must immediately precede fill_offer.',
    );
  }

  let sawAta = false;
  const computeKinds = new Set<string>();
  for (let index = 0; index < ed25519Index; index += 1) {
    const instruction = instructions[index]!;
    if (instruction.programId.equals(ComputeBudgetProgram.programId)) {
      if (sawAta) {
        throw new SolanaClientError(
          'WRONG_INSTRUCTION_ORDER',
          'Compute-budget instructions must precede ATA instructions.',
        );
      }
      let kind: string;
      try {
        kind = ComputeBudgetInstruction.decodeInstructionType(instruction);
      } catch (cause) {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Compute-budget instruction is malformed.',
          cause,
        );
      }
      if (kind !== 'SetComputeUnitLimit' && kind !== 'SetComputeUnitPrice') {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Only compute-unit limit and price instructions are valid for fills.',
        );
      }
      if (computeKinds.has(kind)) {
        throw new SolanaClientError(
          'WRONG_INSTRUCTION_ORDER',
          'Fill transaction contains a duplicate compute-budget setting.',
        );
      }
      computeKinds.add(kind);
    } else if (instruction.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      sawAta = true;
    } else {
      throw new SolanaClientError(
        'WRONG_INSTRUCTION_ORDER',
        'Only compute-budget and ATA instructions may precede Ed25519 verification.',
      );
    }
  }

  const decodedFill = decodeFillOfferInstructionData(new Uint8Array(fill.data));
  if (!bytesEqual(decodedFill.canonicalOffer, expected.canonicalOffer)) {
    throw new SolanaClientError('INTENT_MISMATCH', 'fill_offer canonical bytes changed.');
  }
  const canonical = decodeCanonicalOffer(expected.canonicalOffer);
  if (!toPublicKey(canonical.programId, 'offer programId').equals(programId)) {
    throw new SolanaClientError('DOMAIN_MISMATCH', 'Offer program id does not match fill program.');
  }
  const offerHash = await hashCanonicalOffer(canonical);
  const decodedVerification = decodeOfferSignatureVerificationInstruction(verification);
  const envelopeOfferHash = decodeOfferSignatureEnvelope(decodedVerification.message);
  assertOfferSignatureVerification(verification, {
    publicKey: toPublicKey(canonical.maker, 'maker').toBytes(),
    signature: expected.makerSignature,
    message: createOfferSignatureEnvelope(offerHash),
  });
  if (!bytesEqual(envelopeOfferHash, offerHash)) {
    throw new SolanaClientError(
      'INVALID_SIGNATURE',
      'Offer signature envelope hash does not match the canonical offer hash.',
    );
  }

  const giveNftCount = canonical.give.filter((leg) => leg.type === 'nft').length;
  const hasUsdc = canonical.give.some((leg) => leg.type === 'spl_token');
  const expectedFillAccountCount = 11 + (1 + giveNftCount) * 5 + (hasUsdc ? 3 : 0);
  if (fill.keys.length !== expectedFillAccountCount) {
    throw new SolanaClientError(
      'WRONG_ACCOUNTS',
      'fill_offer account count does not match the canonical basket.',
    );
  }
  const maker = toPublicKey(canonical.maker, 'offer maker');
  const taker = fill.keys[1]!;
  if (!taker.pubkey.equals(toPublicKey(expected.payer, 'reviewed payer'))) {
    throw new SolanaClientError('OWNER_MISMATCH', 'fill_offer taker differs from the payer.');
  }
  if (
    canonical.taker !== null &&
    !taker.pubkey.equals(toPublicKey(canonical.taker, 'offer taker'))
  ) {
    throw new SolanaClientError('OWNER_MISMATCH', 'fill_offer taker differs from the offer.');
  }
  const fixedAccounts = [
    readonly(deriveProtocolConfigPda(programId).address, 'config'),
    signer(taker.pubkey, 'taker', true),
    readonly(maker, 'maker'),
    readonly(deriveMakerStatePda(programId, maker).address, 'makerState'),
    readonly(deriveSettlementAuthorityPda(programId).address, 'settlementAuthority'),
    writable(deriveFillReceiptPda(programId, offerHash).address, 'fillReceipt'),
    readonly(deriveCancelReceiptPda(programId, maker, offerHash).address, 'cancelReceipt'),
    readonly(SYSVAR_INSTRUCTIONS_PUBKEY, 'instructions sysvar'),
    readonly(SYSVAR_CLOCK_PUBKEY, 'clock sysvar'),
    readonly(CLASSIC_TOKEN_PROGRAM_ID, 'token program'),
    readonly(SystemProgram.programId, 'system program'),
  ];
  fixedAccounts.forEach((expectedMeta, index) =>
    assertExactAccountMeta(fill.keys[index], expectedMeta, `fixed role ${index}`),
  );

  const targetMint = toPublicKey(canonical.get[0].mint, 'target mint');
  assertExactAccountMeta(
    fill.keys[11],
    writable(fill.keys[11]!.pubkey, 'target source'),
    'target source',
  );
  assertExactAccountMeta(
    fill.keys[12],
    writable(
      deriveAssociatedTokenAddress({ owner: maker, mint: targetMint }),
      'target destination',
    ),
    'target destination',
  );
  assertExactAccountMeta(fill.keys[13], readonly(targetMint, 'target mint'), 'target mint');
  assertExactAccountMeta(
    fill.keys[14],
    readonly(deriveMetadataPda(targetMint).address, 'target metadata'),
    'target metadata',
  );
  assertExactAccountMeta(
    fill.keys[15],
    readonly(fill.keys[15]!.pubkey, 'target allowlist'),
    'target allowlist',
  );

  const validDestinations = new Set<string>([fill.keys[12]!.pubkey.toBase58()]);
  const giveNftLegs = canonical.give.filter((leg) => leg.type === 'nft');
  for (let index = 0; index < giveNftLegs.length; index += 1) {
    const leg = giveNftLegs[index]!;
    const mint = toPublicKey(leg.mint, `give NFT ${index} mint`);
    const offset = 16 + index * 5;
    assertExactAccountMeta(
      fill.keys[offset],
      writable(fill.keys[offset]!.pubkey, `give NFT ${index} source`),
      `give NFT ${index} source`,
    );
    assertExactAccountMeta(
      fill.keys[offset + 1],
      writable(
        deriveAssociatedTokenAddress({ owner: taker.pubkey, mint }),
        `give NFT ${index} destination`,
      ),
      `give NFT ${index} destination`,
    );
    assertExactAccountMeta(
      fill.keys[offset + 2],
      readonly(mint, `give NFT ${index} mint`),
      `give NFT ${index} mint`,
    );
    assertExactAccountMeta(
      fill.keys[offset + 3],
      readonly(deriveMetadataPda(mint).address, `give NFT ${index} metadata`),
      `give NFT ${index} metadata`,
    );
    assertExactAccountMeta(
      fill.keys[offset + 4],
      readonly(fill.keys[offset + 4]!.pubkey, `give NFT ${index} allowlist`),
      `give NFT ${index} allowlist`,
    );
    validDestinations.add(fill.keys[offset + 1]!.pubkey.toBase58());
  }
  if (hasUsdc) {
    const usdcLeg = canonical.give.find((leg) => leg.type === 'spl_token')!;
    const mint = toPublicKey(usdcLeg.mint, 'USDC mint');
    const offset = 16 + giveNftCount * 5;
    assertExactAccountMeta(
      fill.keys[offset],
      writable(fill.keys[offset]!.pubkey, 'USDC source'),
      'USDC source',
    );
    assertExactAccountMeta(
      fill.keys[offset + 1],
      writable(deriveAssociatedTokenAddress({ owner: taker.pubkey, mint }), 'USDC destination'),
      'USDC destination',
    );
    assertExactAccountMeta(fill.keys[offset + 2], readonly(mint, 'USDC mint'), 'USDC mint');
    validDestinations.add(fill.keys[offset + 1]!.pubkey.toBase58());
  }
  assertUniqueEconomicAccounts(fill.keys);

  const seenAtas = new Set<string>();
  for (let index = 0; index < ed25519Index; index += 1) {
    const instruction = instructions[index]!;
    if (!instruction.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) continue;
    const [payer, associatedToken, owner, mint, systemProgram, tokenProgram] = instruction.keys;
    if (
      instruction.data.length !== 1 ||
      instruction.data[0] !== 1 ||
      instruction.keys.length !== 6 ||
      payer === undefined ||
      associatedToken === undefined ||
      owner === undefined ||
      mint === undefined ||
      systemProgram === undefined ||
      tokenProgram === undefined ||
      !payer.pubkey.equals(taker.pubkey) ||
      !payer.isSigner ||
      !payer.isWritable ||
      associatedToken.isSigner ||
      !associatedToken.isWritable ||
      ((owner.isSigner || owner.isWritable) && !owner.pubkey.equals(taker.pubkey)) ||
      mint.isSigner ||
      mint.isWritable ||
      systemProgram.isSigner ||
      systemProgram.isWritable ||
      tokenProgram.isSigner ||
      tokenProgram.isWritable ||
      !systemProgram.pubkey.equals(SystemProgram.programId) ||
      !tokenProgram.pubkey.equals(CLASSIC_TOKEN_PROGRAM_ID) ||
      !associatedToken.pubkey.equals(
        deriveAssociatedTokenAddress({ owner: owner.pubkey, mint: mint.pubkey }),
      ) ||
      !validDestinations.has(associatedToken.pubkey.toBase58())
    ) {
      throw new SolanaClientError(
        'WRONG_ACCOUNTS',
        'ATA prelude is not an exact idempotent create for a fill destination.',
      );
    }
    const encoded = associatedToken.pubkey.toBase58();
    if (seenAtas.has(encoded)) {
      throw new SolanaClientError('WRONG_ACCOUNTS', 'ATA prelude contains a duplicate account.');
    }
    seenAtas.add(encoded);
  }
}

export function canonicalOfferBytes(input: CanonicalOfferInput): Uint8Array {
  return encodeCanonicalOffer(input);
}
