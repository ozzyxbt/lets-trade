import { createHash } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  execFile as execFileCallback,
  spawn,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';

import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type Signer,
} from '@solana/web3.js';

import { HttpFinalizedRpcClient } from '@desk/deployment-verifier';
import { encodeCanonicalOffer, hashCanonicalOffer, type CanonicalOfferInput } from '@desk/domain';
import {
  ALLOWLIST_CAPABILITIES,
  AllowlistKind,
  CLASSIC_TOKEN_PROGRAM_ID,
  buildAtomicFillInstructionSequence,
  buildClassicDelegationInstructions,
  buildDeterministicV0AtomicFillTransaction,
  assertOfferCreationAtomicFillLookupSnapshot,
  createCancelOfferInstruction,
  createClassicRevokeInstruction,
  createIdempotentAssociatedTokenInstruction,
  createInitMakerStateInstruction,
  createInitializeConfigInstruction,
  createOfferSignatureEnvelope,
  createUpsertAllowlistInstruction,
  deriveAllowlistEntryPda,
  deriveAssociatedTokenAddress,
  deriveOfferCreationAtomicFillLookupAddresses,
  deriveCancelReceiptPda,
  deriveFillReceiptPda,
  deriveMetadataPda,
  deriveProtocolConfigPda,
  deriveSettlementAuthorityPda,
  DESK_PROGRAM_ERROR_CODE,
  getVersionedTransactionWireSize,
  planFrozenAddressLookupTableLifecycle,
  SOLANA_PACKET_DATA_SIZE,
  type DeriveOfferCreationAtomicFillLookupAddressesParams,
  type ReviewedAddressLookupTable,
} from '@desk/solana-client';

import {
  deterministicSalt,
  signEd25519,
  writeKeypairFile,
  writeMetadataFixture,
} from './fixtures.js';
import { verifyLocalnetDeployment } from './deployment-verification.js';
import { createSanitizedLocalnetSummary } from './evidence.js';

const execFile = promisify(execFileCallback);
const PROGRAM_ID = new PublicKey('7b65PDRrqdsUuuAfcyBytzRUEVWae8kegi5Fyp1qJx6j');
const TOOLCHAIN_VERSION = '2.3.0';
const USDC_DECIMALS = 6;
const USDC_AMOUNT_PER_FILL = 1_000_000n;
const INITIAL_USDC_BALANCE = 100_000_000n;
const COMPUTE_UNIT_LIMIT = 1_400_000;
const DEFAULT_RPC_PORT = 18_899;
const DEFAULT_BENCHMARK_RUNS = 3;
const MAX_VALIDATOR_OUTPUT = 80_000;

type MintFixture = Readonly<{
  keypair: Keypair;
  keypairPath: string;
}>;

type ScenarioFixture = Readonly<{
  label: string;
  nftCount: number;
  taker: Keypair;
  target: MintFixture;
  gives: readonly MintFixture[];
}>;

type PreparedFixtures = Readonly<{
  admin: Keypair;
  maker: Keypair;
  taker: Keypair;
  unauthorizedTaker: Keypair;
  benchmarkTakers: readonly Keypair[];
  adminPath: string;
  makerPath: string;
  takerPath: string;
  usdc: MintFixture;
  benchmarkScenarios: readonly ScenarioFixture[];
  packetBoundaryScenario: ScenarioFixture;
  cancelScenario: ScenarioFixture;
  competitionScenario: ScenarioFixture;
  allNfts: readonly MintFixture[];
}>;

type PreparedOffer = Readonly<{
  fixture: ScenarioFixture;
  input: CanonicalOfferInput;
  canonicalOffer: Uint8Array;
  offerHash: Uint8Array;
  makerSignature: Uint8Array;
  instructions: readonly TransactionInstruction[];
  lookupDerivation: DeriveOfferCreationAtomicFillLookupAddressesParams;
  lookupAddresses: readonly PublicKey[];
}>;

type ValidatorHandle = Readonly<{
  child: ChildProcessWithoutNullStreams;
  output: () => string;
}>;

type BenchmarkScenarioEvidence = Readonly<{
  takerScope: 'bound';
  usdc: Readonly<{
    present: true;
    label: 'Test USDC';
    amountBaseUnits: string;
    decimals: number;
  }>;
  computeBudget: Readonly<{
    instructionCount: 2;
    unitLimit: number;
    microLamports: 0;
  }>;
  destinationAtaCreates: Readonly<{
    included: true;
    count: number;
    allDestinationsInitiallyAbsent: true;
  }>;
  simulationRunsRequested: number;
}>;

type BenchmarkEvidence = Readonly<{
  outcome: 'success';
  nftCount: number;
  offerHash: string;
  scenario: BenchmarkScenarioEvidence;
  wireSize: number;
  packetLimit: number;
  totalAccountCount: number;
  staticAccountCount: number;
  lookupWritableCount: number;
  lookupReadonlyCount: number;
  simulationUnitsConsumed: readonly number[];
  submittedResult: Readonly<{
    signature: string;
    err: null;
    commitment: 'finalized';
    computeUnitsConsumed: number | null;
    allDestinationAtasAbsentBeforeSubmission: true;
  }>;
}>;

type PacketBoundaryEvidence = Readonly<{
  outcome: 'failure';
  nftCount: number;
  offerHash: string;
  scenario: BenchmarkScenarioEvidence;
  wireSize: number;
  packetLimit: number;
  totalAccountCount: number;
  staticAccountCount: number;
  lookupWritableCount: number;
  lookupReadonlyCount: number;
  simulationUnitsConsumed: readonly [];
  submittedResult: null;
  rejectedBeforeSimulation: true;
  reason: 'packet_limit';
  programConfigEvaluated: false;
}>;

type SimulationFailureEvidence = Readonly<{
  outcome: 'failure';
  nftCount: number;
  offerHash: string;
  scenario: BenchmarkScenarioEvidence;
  wireSize: number;
  packetLimit: number;
  totalAccountCount: number;
  staticAccountCount: number;
  lookupWritableCount: number;
  lookupReadonlyCount: number;
  simulationUnitsConsumed: readonly number[];
  submittedResult: null;
  rejectedBeforeSubmission: true;
  reason: 'simulation_failure';
  simulationFailures: readonly Readonly<{
    run: number;
    error: string;
    logs: readonly string[];
  }>[];
}>;

type OfferLookupEvidence = Readonly<{
  offerHash: string;
  address: string;
  addressCount: number;
  frozen: true;
  commitment: 'finalized';
  lifecycleSignatures: readonly string[];
  reviewed: ReviewedAddressLookupTable;
}>;

type TokenAccountStateEvidence = Readonly<{
  label: string;
  address: string;
  exists: boolean;
  amount: string | null;
  dataSha256: string | null;
}>;

type EconomicStateEvidence = Readonly<{
  tokenAccounts: readonly TokenAccountStateEvidence[];
  fillReceipt: Readonly<{
    address: string;
    exists: boolean;
    dataSha256: string | null;
  }>;
}>;

type FinalizedFailureEvidence = Readonly<{
  signature: string;
  commitment: 'finalized';
  error: string;
  logs: readonly string[];
  expectedError: Readonly<{
    name: string;
    code: number | null;
    matched: true;
  }>;
}>;

const packageDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(packageDirectory, '../../..');
const runtimeRoot = path.join(repositoryRoot, '.local', 'localnet-p0');
const keysDirectory = path.join(runtimeRoot, 'keys');
const genesisDirectory = path.join(runtimeRoot, 'genesis');
const ledgerDirectory = path.join(runtimeRoot, 'ledger');
const evidenceDirectory = path.join(runtimeRoot, 'evidence');
const reportPath = path.join(evidenceDirectory, 'report.json');
const sanitizedSummaryPath = path.join(
  repositoryRoot,
  'packages',
  'localnet-p0',
  'evidence',
  'localnet-p0-summary.json',
);
const programArtifact = path.join(repositoryRoot, 'target', 'deploy', 'desk_settlement.so');
const idlArtifact = path.join(repositoryRoot, 'target', 'idl', 'desk_settlement.json');

function appendBounded(current: string, next: Uint8Array): string {
  const combined = current + Buffer.from(next).toString('utf8');
  return combined.length <= MAX_VALIDATOR_OUTPUT
    ? combined
    : combined.slice(combined.length - MAX_VALIDATOR_OUTPUT);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function evidenceError(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return (
      JSON.stringify(error, (_key, value: unknown) =>
        typeof value === 'bigint' ? value.toString() : value,
      ) ?? String(error)
    );
  } catch {
    return String(error);
  }
}

function benchmarkScenarioEvidence(
  fixture: ScenarioFixture,
  simulationRunsRequested: number,
): BenchmarkScenarioEvidence {
  return {
    takerScope: 'bound',
    usdc: {
      present: true,
      label: 'Test USDC',
      amountBaseUnits: USDC_AMOUNT_PER_FILL.toString(),
      decimals: USDC_DECIMALS,
    },
    computeBudget: {
      instructionCount: 2,
      unitLimit: COMPUTE_UNIT_LIMIT,
      microLamports: 0,
    },
    destinationAtaCreates: {
      included: true,
      count: fixture.nftCount + 2,
      allDestinationsInitiallyAbsent: true,
    },
    simulationRunsRequested,
  };
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function writeFileAtomically(filePath: string, contents: string): Promise<void> {
  const temporaryPath = `${filePath}.tmp-${process.pid}`;
  await mkdir(path.dirname(filePath), { recursive: true });
  try {
    await writeFile(temporaryPath, contents, 'utf8');
    await rename(temporaryPath, filePath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

async function executable(pathname: string): Promise<boolean> {
  try {
    await access(pathname, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveSolanaBinDirectory(): Promise<string> {
  const candidates = [
    process.env['DESK_SOLANA_BIN_DIR'],
    path.join(repositoryRoot, '.local', 'tooling', 'agave-v2.3.0', 'bin'),
    ...String(process.env['PATH'] ?? '')
      .split(path.delimiter)
      .filter((entry) => entry.length > 0),
  ].filter((entry): entry is string => entry !== undefined && entry.length > 0);
  for (const candidate of candidates) {
    if (await executable(path.join(candidate, 'solana-test-validator'))) return candidate;
  }
  throw new Error(
    'Agave/Solana 2.3.0 was not found. Set DESK_SOLANA_BIN_DIR or run `pnpm localnet:toolchain:install` on Apple Silicon.',
  );
}

async function assertToolVersion(binary: string, expected: string): Promise<string> {
  const { stdout, stderr } = await execFile(binary, ['--version'], { cwd: repositoryRoot });
  const version = `${stdout}${stderr}`.trim();
  if (!version.includes(expected)) {
    throw new Error(`${path.basename(binary)} must be ${expected}; observed: ${version}`);
  }
  return version;
}

async function prepareFixtures(): Promise<PreparedFixtures> {
  await rm(runtimeRoot, { recursive: true, force: true });
  await mkdir(keysDirectory, { recursive: true });
  await mkdir(genesisDirectory, { recursive: true });
  await mkdir(ledgerDirectory, { recursive: true });
  await mkdir(evidenceDirectory, { recursive: true });

  const admin = Keypair.generate();
  const maker = Keypair.generate();
  const taker = Keypair.generate();
  const unauthorizedTaker = Keypair.generate();
  const benchmarkTakers = [
    Keypair.generate(),
    Keypair.generate(),
    Keypair.generate(),
    Keypair.generate(),
  ] as const;
  const adminPath = path.join(keysDirectory, 'admin.json');
  const makerPath = path.join(keysDirectory, 'maker.json');
  const takerPath = path.join(keysDirectory, 'taker.json');
  const unauthorizedTakerPath = path.join(keysDirectory, 'unauthorized-taker.json');
  const benchmarkTakerPaths = benchmarkTakers.map((_keypair, index) =>
    path.join(keysDirectory, `benchmark-taker-n${index + 1}.json`),
  );
  await Promise.all([
    writeKeypairFile(adminPath, admin),
    writeKeypairFile(makerPath, maker),
    writeKeypairFile(takerPath, taker),
    writeKeypairFile(unauthorizedTakerPath, unauthorizedTaker),
    ...benchmarkTakers.map((keypair, index) =>
      writeKeypairFile(benchmarkTakerPaths[index]!, keypair),
    ),
  ]);

  const makeMint = async (label: string, nft: boolean): Promise<MintFixture> => {
    const keypair = Keypair.generate();
    const keypairPath = path.join(keysDirectory, `${label}.json`);
    await writeKeypairFile(keypairPath, keypair);
    if (nft) {
      await writeMetadataFixture({
        directory: genesisDirectory,
        mint: keypair.publicKey,
        updateAuthority: admin.publicKey,
        name: `Desk P0 ${label}`,
      });
    }
    return { keypair, keypairPath };
  };

  const usdc = await makeMint('test-usdc', false);
  const benchmarkScenarios: ScenarioFixture[] = [];
  for (let nftCount = 1; nftCount <= 3; nftCount += 1) {
    const scenarioTaker = benchmarkTakers[nftCount - 1];
    if (scenarioTaker === undefined) throw new Error(`Missing N=${nftCount} benchmark taker.`);
    const target = await makeMint(`n${nftCount}-target`, true);
    const gives: MintFixture[] = [];
    for (let index = 0; index < nftCount; index += 1) {
      gives.push(await makeMint(`n${nftCount}-give-${index + 1}`, true));
    }
    benchmarkScenarios.push({
      label: `n=${nftCount}`,
      nftCount,
      taker: scenarioTaker,
      target,
      gives,
    });
  }
  const packetBoundaryGives: MintFixture[] = [];
  for (let index = 0; index < 4; index += 1) {
    packetBoundaryGives.push(await makeMint(`n4-give-${index + 1}`, true));
  }
  const packetBoundaryScenario: ScenarioFixture = {
    label: 'n=4-packet-boundary',
    nftCount: 4,
    taker: benchmarkTakers[3],
    target: await makeMint('n4-target', true),
    gives: packetBoundaryGives,
  };
  const cancelScenario: ScenarioFixture = {
    label: 'cancelled',
    nftCount: 1,
    taker,
    target: await makeMint('cancel-target', true),
    gives: [await makeMint('cancel-give-1', true)],
  };
  const competitionScenario: ScenarioFixture = {
    label: 'competing-double-fill',
    nftCount: 1,
    taker,
    target: await makeMint('competition-target', true),
    gives: [await makeMint('competition-give-1', true)],
  };
  const allNfts = [
    ...benchmarkScenarios.flatMap((scenario) => [scenario.target, ...scenario.gives]),
    packetBoundaryScenario.target,
    ...packetBoundaryScenario.gives,
    cancelScenario.target,
    ...cancelScenario.gives,
    competitionScenario.target,
    ...competitionScenario.gives,
  ];
  return {
    admin,
    maker,
    taker,
    unauthorizedTaker,
    benchmarkTakers,
    adminPath,
    makerPath,
    takerPath,
    usdc,
    benchmarkScenarios,
    packetBoundaryScenario,
    cancelScenario,
    competitionScenario,
    allNfts,
  };
}

function validatorArguments(input: {
  validatorPort: number;
  adminPath: string;
  reset: boolean;
}): string[] {
  const base = [
    '--ledger',
    ledgerDirectory,
    '--bind-address',
    '127.0.0.1',
    '--rpc-port',
    String(input.validatorPort),
    '--faucet-port',
    String(input.validatorPort + 101),
    '--compute-unit-limit',
    String(COMPUTE_UNIT_LIMIT),
    '--quiet',
  ];
  if (!input.reset) return base;
  return [
    ...base,
    '--reset',
    '--upgradeable-program',
    PROGRAM_ID.toBase58(),
    programArtifact,
    input.adminPath,
    '--account-dir',
    genesisDirectory,
  ];
}

function startValidator(input: {
  validatorBinary: string;
  validatorPort: number;
  adminPath: string;
  reset: boolean;
}): ValidatorHandle {
  const child = spawn(input.validatorBinary, validatorArguments(input), {
    cwd: repositoryRoot,
    env: { ...process.env, RUST_BACKTRACE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.end();
  let output = '';
  child.stdout.on('data', (chunk: Uint8Array) => {
    output = appendBounded(output, chunk);
  });
  child.stderr.on('data', (chunk: Uint8Array) => {
    output = appendBounded(output, chunk);
  });
  return { child, output: () => output };
}

async function stopValidator(handle: ValidatorHandle): Promise<void> {
  if (handle.child.exitCode !== null) return;
  handle.child.kill('SIGINT');
  await Promise.race([
    new Promise<void>((resolve) => handle.child.once('exit', () => resolve())),
    sleep(20_000).then(() => {
      if (handle.child.exitCode === null) handle.child.kill('SIGTERM');
    }),
  ]);
}

async function waitForRpc(connection: Connection, handle: ValidatorHandle): Promise<void> {
  let lastError = 'RPC not ready';
  for (let attempt = 0; attempt < 180; attempt += 1) {
    if (handle.child.exitCode !== null) {
      throw new Error(
        `Validator exited with code ${handle.child.exitCode}.\n${handle.output().slice(-8_000)}`,
      );
    }
    try {
      await connection.getVersion();
      return;
    } catch (error) {
      lastError = errorMessage(error);
      await sleep(500);
    }
  }
  throw new Error(`Validator RPC did not become ready: ${lastError}`);
}

async function airdrop(connection: Connection, recipient: PublicKey, sol: number): Promise<string> {
  const signature = await connection.requestAirdrop(recipient, sol * LAMPORTS_PER_SOL);
  await waitForSignature(connection, signature, 'confirmed');
  return signature;
}

async function waitForSignature(
  connection: Connection,
  signature: string,
  commitment: 'confirmed' | 'finalized',
): Promise<void> {
  const outcome = await waitForSignatureOutcome(connection, signature, commitment);
  if (outcome.error !== null) {
    throw new Error(`Transaction ${signature} failed: ${evidenceError(outcome.error)}`);
  }
}

async function waitForSignatureOutcome(
  connection: Connection,
  signature: string,
  commitment: 'confirmed' | 'finalized',
): Promise<Readonly<{ error: unknown; confirmationStatus: 'confirmed' | 'finalized' }>> {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const response = await connection.getSignatureStatuses([signature], {
      searchTransactionHistory: true,
    });
    const status = response.value[0];
    if (
      status !== null &&
      status !== undefined &&
      (status.confirmationStatus === 'finalized' ||
        (commitment === 'confirmed' && status.confirmationStatus === 'confirmed'))
    ) {
      return {
        error: status.err ?? null,
        confirmationStatus: status.confirmationStatus === 'finalized' ? 'finalized' : 'confirmed',
      };
    }
    await sleep(250);
  }
  throw new Error(`Transaction ${signature} did not reach ${commitment}.`);
}

async function sendLegacy(input: {
  connection: Connection;
  payer: Keypair;
  signers: readonly Signer[];
  instructions: readonly TransactionInstruction[];
  commitment?: 'confirmed' | 'finalized';
}): Promise<string> {
  const latest = await input.connection.getLatestBlockhash('confirmed');
  const transaction = new Transaction({
    feePayer: input.payer.publicKey,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
  });
  transaction.add(...input.instructions);
  transaction.sign(input.payer, ...input.signers);
  const signature = await input.connection.sendRawTransaction(transaction.serialize(), {
    skipPreflight: false,
    maxRetries: 3,
  });
  const commitment = input.commitment ?? 'confirmed';
  await waitForSignature(input.connection, signature, commitment);
  return signature;
}

async function runSplToken(binary: string, args: readonly string[]): Promise<void> {
  try {
    await execFile(binary, [...args], {
      cwd: repositoryRoot,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch (error) {
    throw new Error(`spl-token ${args[0] ?? ''} failed: ${errorMessage(error)}`);
  }
}

async function seedTokens(input: {
  splTokenBinary: string;
  rpcUrl: string;
  fixtures: PreparedFixtures;
}): Promise<void> {
  const relativeAdminPath = path.relative(repositoryRoot, input.fixtures.adminPath);
  const common = ['--url', input.rpcUrl, '--fee-payer', relativeAdminPath];
  const createMint = async (mint: MintFixture, decimals: number): Promise<void> => {
    await runSplToken(input.splTokenBinary, [
      'create-token',
      ...common,
      '--mint-authority',
      input.fixtures.admin.publicKey.toBase58(),
      '--decimals',
      String(decimals),
      path.relative(repositoryRoot, mint.keypairPath),
      '--output',
      'json',
    ]);
  };
  const createAndMint = async (
    mint: MintFixture,
    owner: PublicKey,
    amount: string,
  ): Promise<void> => {
    await runSplToken(input.splTokenBinary, [
      'create-account',
      ...common,
      '--owner',
      owner.toBase58(),
      mint.keypair.publicKey.toBase58(),
      '--output',
      'json',
    ]);
    const tokenAccount = deriveAssociatedTokenAddress({ owner, mint: mint.keypair.publicKey });
    await runSplToken(input.splTokenBinary, [
      'mint',
      ...common,
      '--mint-authority',
      relativeAdminPath,
      mint.keypair.publicKey.toBase58(),
      amount,
      tokenAccount.toBase58(),
      '--output',
      'json',
    ]);
  };

  await createMint(input.fixtures.usdc, USDC_DECIMALS);
  for (const nft of input.fixtures.allNfts) await createMint(nft, 0);
  await createAndMint(input.fixtures.usdc, input.fixtures.maker.publicKey, '100');
  for (const scenario of [
    ...input.fixtures.benchmarkScenarios,
    input.fixtures.packetBoundaryScenario,
    input.fixtures.cancelScenario,
    input.fixtures.competitionScenario,
  ]) {
    await createAndMint(scenario.target, scenario.taker.publicKey, '1');
    for (const give of scenario.gives) {
      await createAndMint(give, input.fixtures.maker.publicKey, '1');
    }
  }
}

async function initializeProtocol(input: {
  connection: Connection;
  fixtures: PreparedFixtures;
  clusterGenesisHash: Uint8Array;
}): Promise<{
  configSignature: string;
  allowlistSignatures: readonly string[];
  makerStateSignature: string;
}> {
  const configSignature = await sendLegacy({
    connection: input.connection,
    payer: input.fixtures.admin,
    signers: [],
    instructions: [
      createInitializeConfigInstruction({
        programId: PROGRAM_ID,
        admin: input.fixtures.admin.publicKey,
        clusterGenesisHash: input.clusterGenesisHash,
        usdcMint: input.fixtures.usdc.keypair.publicKey,
        maxGiveNfts: 2,
      }),
    ],
  });
  const allowlistSignatures: string[] = [];
  for (const nft of input.fixtures.allNfts) {
    allowlistSignatures.push(
      await sendLegacy({
        connection: input.connection,
        payer: input.fixtures.admin,
        signers: [],
        instructions: [
          createUpsertAllowlistInstruction({
            programId: PROGRAM_ID,
            admin: input.fixtures.admin.publicKey,
            kind: AllowlistKind.Mint,
            key: nft.keypair.publicKey,
            capabilities: ALLOWLIST_CAPABILITIES.classicSplSettlement,
            active: true,
          }),
        ],
      }),
    );
  }
  const makerStateSignature = await sendLegacy({
    connection: input.connection,
    payer: input.fixtures.maker,
    signers: [],
    instructions: [
      createInitMakerStateInstruction({
        programId: PROGRAM_ID,
        maker: input.fixtures.maker.publicKey,
      }),
    ],
  });
  return { configSignature, allowlistSignatures, makerStateSignature };
}

async function approveMakerAssets(input: {
  connection: Connection;
  fixtures: PreparedFixtures;
}): Promise<readonly string[]> {
  const settlementAuthority = deriveSettlementAuthorityPda(PROGRAM_ID).address;
  const giveMints = [
    ...input.fixtures.benchmarkScenarios.flatMap((scenario) => scenario.gives),
    ...input.fixtures.cancelScenario.gives,
    ...input.fixtures.competitionScenario.gives,
  ];
  const instructions = buildClassicDelegationInstructions({
    owner: input.fixtures.maker.publicKey,
    settlementAuthority,
    legs: [
      ...giveMints.map((mint) => ({
        type: 'nft' as const,
        source: deriveAssociatedTokenAddress({
          owner: input.fixtures.maker.publicKey,
          mint: mint.keypair.publicKey,
        }),
        mint: mint.keypair.publicKey,
      })),
      {
        type: 'spl_token' as const,
        source: deriveAssociatedTokenAddress({
          owner: input.fixtures.maker.publicKey,
          mint: input.fixtures.usdc.keypair.publicKey,
        }),
        mint: input.fixtures.usdc.keypair.publicKey,
        amountBaseUnits: USDC_AMOUNT_PER_FILL * 4n,
        decimals: USDC_DECIMALS,
      },
    ],
  });
  const signatures: string[] = [];
  for (let offset = 0; offset < instructions.length; offset += 3) {
    signatures.push(
      await sendLegacy({
        connection: input.connection,
        payer: input.fixtures.maker,
        signers: [],
        instructions: instructions.slice(offset, offset + 3),
      }),
    );
  }
  return signatures;
}

function comparePublicKeys(left: MintFixture, right: MintFixture): number {
  return Buffer.compare(
    Buffer.from(left.keypair.publicKey.toBytes()),
    Buffer.from(right.keypair.publicKey.toBytes()),
  );
}

async function prepareOffer(input: {
  fixture: ScenarioFixture;
  fixtures: PreparedFixtures;
  clusterGenesisHash: PublicKey;
  expiryUnix: bigint;
  canonicalTaker?: PublicKey | null;
  executionTaker?: PublicKey;
  targetSourceOwner?: PublicKey;
}): Promise<PreparedOffer> {
  const sortedGives = [...input.fixture.gives].sort(comparePublicKeys);
  const canonicalTaker =
    input.canonicalTaker === undefined ? input.fixture.taker.publicKey : input.canonicalTaker;
  const executionTaker = input.executionTaker ?? input.fixture.taker.publicKey;
  const targetSourceOwner = input.targetSourceOwner ?? input.fixture.taker.publicKey;
  const offerInput: CanonicalOfferInput = {
    version: 1,
    chain: 'solana',
    clusterGenesisHash: input.clusterGenesisHash.toBase58(),
    programId: PROGRAM_ID.toBase58(),
    maker: input.fixtures.maker.publicKey.toBase58(),
    taker: canonicalTaker?.toBase58() ?? null,
    get: [
      {
        type: 'nft',
        mint: input.fixture.target.keypair.publicKey.toBase58(),
        tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
        amount: '1',
      },
    ],
    give: [
      ...sortedGives.map((mint) => ({
        type: 'nft' as const,
        mint: mint.keypair.publicKey.toBase58(),
        tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
        amount: '1' as const,
      })),
      {
        type: 'spl_token',
        mint: input.fixtures.usdc.keypair.publicKey.toBase58(),
        amountBaseUnits: USDC_AMOUNT_PER_FILL,
      },
    ],
    expiryUnix: input.expiryUnix,
    nonce: BigInt(input.fixture.nftCount),
    salt: deterministicSalt(input.fixture.label),
  };
  const canonicalOffer = encodeCanonicalOffer(offerInput);
  const offerHash = await hashCanonicalOffer(offerInput);
  const makerSignature = signEd25519(input.fixtures.maker, createOfferSignatureEnvelope(offerHash));
  const getMint = input.fixture.target.keypair.publicKey;
  const accounts = {
    taker: executionTaker,
    getNft: {
      source: deriveAssociatedTokenAddress({
        owner: targetSourceOwner,
        mint: getMint,
      }),
      destination: deriveAssociatedTokenAddress({
        owner: input.fixtures.maker.publicKey,
        mint: getMint,
      }),
      mint: getMint,
      metadata: deriveMetadataPda(getMint).address,
      allowlist: { kind: AllowlistKind.Mint, key: getMint },
    },
    giveNfts: sortedGives.map((give) => {
      const mint = give.keypair.publicKey;
      return {
        source: deriveAssociatedTokenAddress({ owner: input.fixtures.maker.publicKey, mint }),
        destination: deriveAssociatedTokenAddress({ owner: executionTaker, mint }),
        mint,
        metadata: deriveMetadataPda(mint).address,
        allowlist: { kind: AllowlistKind.Mint, key: mint },
      };
    }),
    usdc: {
      source: deriveAssociatedTokenAddress({
        owner: input.fixtures.maker.publicKey,
        mint: input.fixtures.usdc.keypair.publicKey,
      }),
      destination: deriveAssociatedTokenAddress({
        owner: executionTaker,
        mint: input.fixtures.usdc.keypair.publicKey,
      }),
      mint: input.fixtures.usdc.keypair.publicKey,
    },
  };
  const ataInstructions = [
    createIdempotentAssociatedTokenInstruction({
      payer: executionTaker,
      owner: input.fixtures.maker.publicKey,
      mint: getMint,
    }),
    ...sortedGives.map((give) =>
      createIdempotentAssociatedTokenInstruction({
        payer: executionTaker,
        owner: executionTaker,
        mint: give.keypair.publicKey,
      }),
    ),
    createIdempotentAssociatedTokenInstruction({
      payer: executionTaker,
      owner: executionTaker,
      mint: input.fixtures.usdc.keypair.publicKey,
    }),
  ];
  const instructions = await buildAtomicFillInstructionSequence({
    programId: PROGRAM_ID,
    expectedClusterGenesisHash: input.clusterGenesisHash,
    canonicalOffer,
    makerSignature,
    accounts,
    computeBudgetInstructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_UNIT_LIMIT }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 0 }),
    ],
    ataInstructions,
  });
  const lookupDerivation: DeriveOfferCreationAtomicFillLookupAddressesParams = {
    programId: PROGRAM_ID,
    expectedClusterGenesisHash: input.clusterGenesisHash,
    canonicalOffer,
    targetNftAllowlist: { kind: AllowlistKind.Mint, key: getMint },
    giveNfts: sortedGives.map((give) => ({
      source: deriveAssociatedTokenAddress({
        owner: input.fixtures.maker.publicKey,
        mint: give.keypair.publicKey,
      }),
      mint: give.keypair.publicKey,
      allowlist: { kind: AllowlistKind.Mint, key: give.keypair.publicKey },
    })),
    usdc: {
      source: deriveAssociatedTokenAddress({
        owner: input.fixtures.maker.publicKey,
        mint: input.fixtures.usdc.keypair.publicKey,
      }),
      mint: input.fixtures.usdc.keypair.publicKey,
    },
  };
  const lookupAddresses = await deriveOfferCreationAtomicFillLookupAddresses(lookupDerivation);
  return {
    fixture: input.fixture,
    input: offerInput,
    canonicalOffer,
    offerHash,
    makerSignature,
    instructions,
    lookupDerivation,
    lookupAddresses,
  };
}

async function waitForSlotAfter(
  connection: Connection,
  slot: number,
  commitment: 'confirmed' | 'finalized',
): Promise<number> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const observed = await connection.getSlot(commitment);
    if (observed > slot) return observed;
    await sleep(250);
  }
  throw new Error(`Validator did not advance beyond slot ${slot}.`);
}

async function createFrozenLookupTable(input: {
  connection: Connection;
  maker: Keypair;
  offer: PreparedOffer;
}): Promise<OfferLookupEvidence> {
  // The lookup-table program checks SlotHashes in the executing bank. A
  // finalized ancestor is deterministic here; a fast local confirmed head can
  // briefly be ahead of the bank's visible SlotHashes window.
  const recentSlot = await input.connection.getSlot('finalized');
  const plan = planFrozenAddressLookupTableLifecycle({
    authority: input.maker.publicKey,
    payer: input.maker.publicKey,
    recentSlot,
    makerKnownAddresses: input.offer.lookupAddresses,
  });
  const signatures: string[] = [];
  let lastExtendedSlot = recentSlot;
  for (const step of plan.steps) {
    if (step.kind === 'freeze') {
      await waitForSlotAfter(input.connection, lastExtendedSlot, 'confirmed');
    }
    signatures.push(
      await sendLegacy({
        connection: input.connection,
        payer: input.maker,
        signers: [],
        instructions: step.instructions,
      }),
    );
    if (step.kind === 'extend') {
      const observed = await input.connection.getAddressLookupTable(plan.tableAddress, {
        commitment: 'confirmed',
      });
      if (observed.value === null) throw new Error('Extended lookup table is missing.');
      lastExtendedSlot = observed.value.state.lastExtendedSlot;
    }
  }
  for (const signature of signatures) {
    await waitForSignature(input.connection, signature, 'finalized');
  }
  await waitForSlotAfter(input.connection, lastExtendedSlot, 'finalized');
  const response = await input.connection.getAddressLookupTable(plan.tableAddress, {
    commitment: 'finalized',
  });
  const account = response.value;
  if (account === null) throw new Error('Created address lookup table is missing.');
  if (account.state.authority !== undefined)
    throw new Error('Address lookup table was not frozen.');
  if (account.state.addresses.length !== plan.addresses.length) {
    throw new Error('Address lookup table address count does not match its frozen plan.');
  }
  await assertOfferCreationAtomicFillLookupSnapshot(plan.snapshot, input.offer.lookupDerivation);
  return {
    offerHash: hex(input.offer.offerHash),
    address: account.key.toBase58(),
    addressCount: account.state.addresses.length,
    frozen: true,
    commitment: 'finalized',
    lifecycleSignatures: signatures,
    reviewed: { account, snapshot: plan.snapshot },
  };
}

async function buildSignedFill(input: {
  connection: Connection;
  taker: Keypair;
  offer: PreparedOffer;
  lookupTable: ReviewedAddressLookupTable;
}): Promise<{
  transaction: VersionedTransaction;
  blockhash: string;
  lastValidBlockHeight: number;
  wireSize: number;
  packetLimit: number;
  staticAccountCount: number;
  lookupWritableCount: number;
  lookupReadonlyCount: number;
}> {
  const latest = await input.connection.getLatestBlockhash('confirmed');
  const built = await buildDeterministicV0AtomicFillTransaction({
    payer: input.taker.publicKey,
    recentBlockhash: latest.blockhash,
    instructions: input.offer.instructions,
    lookupTable: input.lookupTable,
    programId: PROGRAM_ID,
    canonicalOffer: input.offer.canonicalOffer,
    makerSignature: input.offer.makerSignature,
  });
  built.transaction.sign([input.taker]);
  return {
    transaction: built.transaction,
    ...latest,
    wireSize: built.wireSize,
    packetLimit: built.packetLimit,
    staticAccountCount: built.staticAccountCount,
    lookupWritableCount: built.lookupWritableCount,
    lookupReadonlyCount: built.lookupReadonlyCount,
  };
}

async function measureFillShape(input: {
  connection: Connection;
  taker: PublicKey;
  offer: PreparedOffer;
  lookupTable: ReviewedAddressLookupTable;
}): Promise<
  Readonly<{
    wireSize: number;
    packetLimit: number;
    totalAccountCount: number;
    staticAccountCount: number;
    lookupWritableCount: number;
    lookupReadonlyCount: number;
  }>
> {
  const latest = await input.connection.getLatestBlockhash('confirmed');
  const message = new TransactionMessage({
    payerKey: input.taker,
    recentBlockhash: latest.blockhash,
    instructions: [...input.offer.instructions],
  }).compileToV0Message([input.lookupTable.account]);
  const lookup = message.addressTableLookups[0];
  if (lookup === undefined) throw new Error('Measured fill did not use its exact lookup table.');
  const wireSize = getVersionedTransactionWireSize(message);
  const lookupWritableCount = lookup.writableIndexes.length;
  const lookupReadonlyCount = lookup.readonlyIndexes.length;
  return {
    wireSize,
    packetLimit: SOLANA_PACKET_DATA_SIZE,
    totalAccountCount: message.staticAccountKeys.length + lookupWritableCount + lookupReadonlyCount,
    staticAccountCount: message.staticAccountKeys.length,
    lookupWritableCount,
    lookupReadonlyCount,
  };
}

async function simulateFill(input: {
  connection: Connection;
  taker: Keypair;
  offer: PreparedOffer;
  lookupTable: ReviewedAddressLookupTable;
}): Promise<{
  built: Awaited<ReturnType<typeof buildSignedFill>>;
  units: number;
  error: unknown;
  logs: readonly string[];
}> {
  const built = await buildSignedFill(input);
  const simulation = await input.connection.simulateTransaction(built.transaction, {
    commitment: 'processed',
    sigVerify: true,
  });
  return {
    built,
    units: simulation.value.unitsConsumed ?? 0,
    error: simulation.value.err,
    logs: simulation.value.logs ?? [],
  };
}

async function submitFill(input: {
  connection: Connection;
  taker: Keypair;
  offer: PreparedOffer;
  lookupTable: ReviewedAddressLookupTable;
}): Promise<{ signature: string; units: number | null }> {
  const built = await buildSignedFill(input);
  const signature = await input.connection.sendTransaction(built.transaction, {
    skipPreflight: false,
    maxRetries: 3,
  });
  await waitForSignature(input.connection, signature, 'finalized');
  const transaction = await input.connection.getTransaction(signature, {
    commitment: 'finalized',
    maxSupportedTransactionVersion: 0,
  });
  return { signature, units: transaction?.meta?.computeUnitsConsumed ?? null };
}

async function submitExpectedTransactionFailure(input: {
  connection: Connection;
  transaction: VersionedTransaction;
  expectedName: string;
  expectedCode?: number;
}): Promise<FinalizedFailureEvidence> {
  const signature = await input.connection.sendRawTransaction(input.transaction.serialize(), {
    skipPreflight: true,
    maxRetries: 3,
  });
  const outcome = await waitForSignatureOutcome(input.connection, signature, 'finalized');
  if (outcome.error === null) {
    throw new Error(`${input.expectedName} negative transaction unexpectedly succeeded.`);
  }
  const transaction = await input.connection.getTransaction(signature, {
    commitment: 'finalized',
    maxSupportedTransactionVersion: 0,
  });
  const logs = transaction?.meta?.logMessages ?? [];
  const expectedNameLower = input.expectedName.toLowerCase();
  const matched = logs.some((log) => {
    const lower = log.toLowerCase();
    if (lower.includes(expectedNameLower)) return true;
    if (input.expectedCode === undefined) return false;
    return (
      lower.includes(`error number: ${input.expectedCode}`) ||
      lower.includes(`custom program error: 0x${input.expectedCode.toString(16)}`)
    );
  });
  if (!matched) {
    throw new Error(
      `${input.expectedName} negative transaction failed with the wrong evidence: ${evidenceError(outcome.error)}\n${logs.join('\n')}`,
    );
  }
  return {
    signature,
    commitment: 'finalized',
    error: evidenceError(outcome.error),
    logs,
    expectedError: {
      name: input.expectedName,
      code: input.expectedCode ?? null,
      matched: true,
    },
  };
}

async function submitExpectedFillFailure(input: {
  connection: Connection;
  taker: Keypair;
  offer: PreparedOffer;
  lookupTable: ReviewedAddressLookupTable;
  expectedName: string;
  expectedCode: number;
}): Promise<FinalizedFailureEvidence> {
  const built = await buildSignedFill(input);
  return submitExpectedTransactionFailure({
    connection: input.connection,
    transaction: built.transaction,
    expectedName: input.expectedName,
    expectedCode: input.expectedCode,
  });
}

async function tokenAmount(connection: Connection, address: PublicKey): Promise<bigint> {
  const balance = await connection.getTokenAccountBalance(address, 'finalized');
  return BigInt(balance.value.amount);
}

async function assertTokenAmount(
  connection: Connection,
  address: PublicKey,
  expected: bigint,
  label: string,
): Promise<void> {
  const actual = await tokenAmount(connection, address);
  if (actual !== expected) throw new Error(`${label}: expected ${expected}, observed ${actual}.`);
}

async function assertSettledBalances(input: {
  connection: Connection;
  fixtures: PreparedFixtures;
  scenario: ScenarioFixture;
  fillsCompleted: number;
}): Promise<void> {
  const targetMint = input.scenario.target.keypair.publicKey;
  await assertTokenAmount(
    input.connection,
    deriveAssociatedTokenAddress({ owner: input.scenario.taker.publicKey, mint: targetMint }),
    0n,
    `${input.scenario.label} target source`,
  );
  await assertTokenAmount(
    input.connection,
    deriveAssociatedTokenAddress({ owner: input.fixtures.maker.publicKey, mint: targetMint }),
    1n,
    `${input.scenario.label} target destination`,
  );
  for (const give of input.scenario.gives) {
    const mint = give.keypair.publicKey;
    await assertTokenAmount(
      input.connection,
      deriveAssociatedTokenAddress({ owner: input.fixtures.maker.publicKey, mint }),
      0n,
      `${input.scenario.label} give source`,
    );
    await assertTokenAmount(
      input.connection,
      deriveAssociatedTokenAddress({ owner: input.scenario.taker.publicKey, mint }),
      1n,
      `${input.scenario.label} give destination`,
    );
  }
  const usdcMint = input.fixtures.usdc.keypair.publicKey;
  await assertTokenAmount(
    input.connection,
    deriveAssociatedTokenAddress({ owner: input.fixtures.maker.publicKey, mint: usdcMint }),
    INITIAL_USDC_BALANCE - USDC_AMOUNT_PER_FILL * BigInt(input.fillsCompleted),
    `${input.scenario.label} maker Test USDC`,
  );
  await assertTokenAmount(
    input.connection,
    deriveAssociatedTokenAddress({ owner: input.scenario.taker.publicKey, mint: usdcMint }),
    USDC_AMOUNT_PER_FILL,
    `${input.scenario.label} taker Test USDC`,
  );
}

async function assertProgramAccount(
  connection: Connection,
  address: PublicKey,
  label: string,
): Promise<Uint8Array> {
  const account = await connection.getAccountInfo(address, 'finalized');
  if (account === null) throw new Error(`${label} is missing.`);
  if (!account.owner.equals(PROGRAM_ID)) throw new Error(`${label} has an unexpected owner.`);
  return new Uint8Array(account.data);
}

async function accountAbsent(connection: Connection, address: PublicKey): Promise<boolean> {
  return (await connection.getAccountInfo(address, 'finalized')) === null;
}

async function tokenAccountStateEvidence(
  connection: Connection,
  label: string,
  address: PublicKey,
): Promise<TokenAccountStateEvidence> {
  const account = await connection.getAccountInfo(address, 'finalized');
  if (account === null) {
    return { label, address: address.toBase58(), exists: false, amount: null, dataSha256: null };
  }
  const balance = await connection.getTokenAccountBalance(address, 'finalized');
  return {
    label,
    address: address.toBase58(),
    exists: true,
    amount: balance.value.amount,
    dataSha256: createHash('sha256').update(account.data).digest('hex'),
  };
}

async function captureEconomicState(input: {
  connection: Connection;
  fixtures: PreparedFixtures;
  offer: PreparedOffer;
  executionTaker?: PublicKey;
  targetSourceOwner?: PublicKey;
}): Promise<EconomicStateEvidence> {
  const executionTaker = input.executionTaker ?? input.offer.fixture.taker.publicKey;
  const targetSourceOwner = input.targetSourceOwner ?? input.offer.fixture.taker.publicKey;
  const tokenAccounts: Array<Promise<TokenAccountStateEvidence>> = [];
  const targetMint = input.offer.fixture.target.keypair.publicKey;
  tokenAccounts.push(
    tokenAccountStateEvidence(
      input.connection,
      'target.source',
      deriveAssociatedTokenAddress({ owner: targetSourceOwner, mint: targetMint }),
    ),
    tokenAccountStateEvidence(
      input.connection,
      'target.destination',
      deriveAssociatedTokenAddress({ owner: input.fixtures.maker.publicKey, mint: targetMint }),
    ),
  );
  for (const [index, give] of [...input.offer.fixture.gives].sort(comparePublicKeys).entries()) {
    const mint = give.keypair.publicKey;
    tokenAccounts.push(
      tokenAccountStateEvidence(
        input.connection,
        `give.${index}.source`,
        deriveAssociatedTokenAddress({ owner: input.fixtures.maker.publicKey, mint }),
      ),
      tokenAccountStateEvidence(
        input.connection,
        `give.${index}.destination`,
        deriveAssociatedTokenAddress({ owner: executionTaker, mint }),
      ),
    );
  }
  const usdcMint = input.fixtures.usdc.keypair.publicKey;
  tokenAccounts.push(
    tokenAccountStateEvidence(
      input.connection,
      'usdc.source',
      deriveAssociatedTokenAddress({ owner: input.fixtures.maker.publicKey, mint: usdcMint }),
    ),
    tokenAccountStateEvidence(
      input.connection,
      'usdc.destination',
      deriveAssociatedTokenAddress({ owner: executionTaker, mint: usdcMint }),
    ),
  );
  const fillReceiptAddress = deriveFillReceiptPda(PROGRAM_ID, input.offer.offerHash).address;
  const fillReceiptAccount = await input.connection.getAccountInfo(fillReceiptAddress, 'finalized');
  return {
    tokenAccounts: await Promise.all(tokenAccounts),
    fillReceipt: {
      address: fillReceiptAddress.toBase58(),
      exists: fillReceiptAccount !== null,
      dataSha256:
        fillReceiptAccount === null
          ? null
          : createHash('sha256').update(fillReceiptAccount.data).digest('hex'),
    },
  };
}

function assertEconomicStateUnchanged(
  before: EconomicStateEvidence,
  after: EconomicStateEvidence,
  label: string,
): void {
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error(`${label} changed economic balances, account data, or fill receipt state.`);
  }
}

function assertAllDestinationAtasAbsentBeforeSubmission(
  state: EconomicStateEvidence,
  label: string,
): void {
  const destinations = state.tokenAccounts.filter((account) =>
    account.label.endsWith('destination'),
  );
  if (destinations.length === 0 || destinations.some((account) => account.exists)) {
    throw new Error(`${label} did not start with every destination ATA absent.`);
  }
  if (state.fillReceipt.exists) {
    throw new Error(`${label} unexpectedly had a fill receipt before submission.`);
  }
}

async function classicDelegationEvidence(
  connection: Connection,
  address: PublicKey,
): Promise<Readonly<{ delegate: string | null; delegatedAmount: string }>> {
  const response = await connection.getParsedAccountInfo(address, 'finalized');
  const data = response.value?.data;
  if (data === undefined || Buffer.isBuffer(data) || !('parsed' in data)) {
    throw new Error(`Token account ${address.toBase58()} did not return parsed delegation data.`);
  }
  const parsed = data.parsed as {
    info?: {
      delegate?: string;
      delegatedAmount?: { amount?: string };
    };
  };
  return {
    delegate: parsed.info?.delegate ?? null,
    delegatedAmount: parsed.info?.delegatedAmount?.amount ?? '0',
  };
}

function createDeliberatelyInvalidMakerLegInstruction(input: {
  maker: PublicKey;
  source: PublicKey;
  destination: PublicKey;
  mint: PublicKey;
}): TransactionInstruction {
  // Classic SPL Token TransferChecked. The atomic fill consumes `source`
  // first, so this appended duplicate maker leg deterministically fails with
  // insufficient token funds after all fill transfers have executed.
  const data = new Uint8Array(10);
  data[0] = 12;
  data[1] = 1;
  data[9] = 0;
  return new TransactionInstruction({
    programId: CLASSIC_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: input.source, isSigner: false, isWritable: true },
      { pubkey: input.mint, isSigner: false, isWritable: false },
      { pubkey: input.destination, isSigner: false, isWritable: true },
      { pubkey: input.maker, isSigner: true, isWritable: false },
    ],
    data: data as TransactionInstruction['data'],
  });
}

async function buildLateMakerLegFailureTransaction(input: {
  connection: Connection;
  fixtures: PreparedFixtures;
  offer: PreparedOffer;
  lookupTable: ReviewedAddressLookupTable;
}): Promise<
  Readonly<{
    transaction: VersionedTransaction;
    wireSize: number;
    failingInstructionIndex: number;
  }>
> {
  const give = [...input.offer.fixture.gives].sort(comparePublicKeys)[0];
  if (give === undefined) throw new Error('Late-leg rollback fixture has no maker NFT leg.');
  const mint = give.keypair.publicKey;
  const invalidMakerLeg = createDeliberatelyInvalidMakerLegInstruction({
    maker: input.fixtures.maker.publicKey,
    source: deriveAssociatedTokenAddress({ owner: input.fixtures.maker.publicKey, mint }),
    destination: deriveAssociatedTokenAddress({ owner: input.fixtures.taker.publicKey, mint }),
    mint,
  });
  const latest = await input.connection.getLatestBlockhash('confirmed');
  const message = new TransactionMessage({
    payerKey: input.fixtures.taker.publicKey,
    recentBlockhash: latest.blockhash,
    instructions: [...input.offer.instructions, invalidMakerLeg],
  }).compileToV0Message([input.lookupTable.account]);
  const wireSize = getVersionedTransactionWireSize(message);
  if (wireSize > SOLANA_PACKET_DATA_SIZE) {
    throw new Error(
      `Late-leg rollback transaction requires ${wireSize}/${SOLANA_PACKET_DATA_SIZE} bytes.`,
    );
  }
  const transaction = new VersionedTransaction(message);
  transaction.sign([input.fixtures.taker, input.fixtures.maker]);
  return {
    transaction,
    wireSize,
    failingInstructionIndex: input.offer.instructions.length,
  };
}

async function buildUnauthorizedTakerFailureTransaction(input: {
  connection: Connection;
  fixtures: PreparedFixtures;
  offer: PreparedOffer;
  lookupTable: ReviewedAddressLookupTable;
}): Promise<Readonly<{ transaction: VersionedTransaction; wireSize: number }>> {
  const fillIndex = input.offer.instructions.length - 1;
  const unauthorizedInstructions = input.offer.instructions.map(
    (instruction, index) =>
      new TransactionInstruction({
        programId: instruction.programId,
        keys: instruction.keys.map((meta, metaIndex) => {
          const isFillTaker = index === fillIndex && metaIndex === 1;
          const isEarlierTakerSigner =
            index < fillIndex &&
            meta.isSigner &&
            meta.pubkey.equals(input.fixtures.taker.publicKey);
          return isFillTaker || isEarlierTakerSigner
            ? { ...meta, pubkey: input.fixtures.unauthorizedTaker.publicKey }
            : meta;
        }),
        data: instruction.data,
      }),
  );
  const latest = await input.connection.getLatestBlockhash('confirmed');
  const message = new TransactionMessage({
    payerKey: input.fixtures.unauthorizedTaker.publicKey,
    recentBlockhash: latest.blockhash,
    instructions: unauthorizedInstructions,
  }).compileToV0Message([input.lookupTable.account]);
  const wireSize = getVersionedTransactionWireSize(message);
  if (wireSize > SOLANA_PACKET_DATA_SIZE) {
    throw new Error(
      `Unauthorized-taker transaction requires ${wireSize}/${SOLANA_PACKET_DATA_SIZE} bytes.`,
    );
  }
  const transaction = new VersionedTransaction(message);
  transaction.sign([input.fixtures.unauthorizedTaker]);
  return { transaction, wireSize };
}

async function submitCompetingDoubleFill(input: {
  connection: Connection;
  taker: Keypair;
  offer: PreparedOffer;
  lookupTable: ReviewedAddressLookupTable;
}): Promise<
  Readonly<{
    attempts: readonly Readonly<{
      signature: string;
      blockhash: string;
      commitment: 'finalized';
      error: string | null;
      logs: readonly string[];
      computeUnitsConsumed: number | null;
    }>[];
    successfulSignature: string;
    failedSignature: string;
    exactlyOneSettled: true;
  }>
> {
  const first = await buildSignedFill(input);
  let second: Awaited<ReturnType<typeof buildSignedFill>> | undefined;
  let observedSlot = await input.connection.getSlot('confirmed');
  for (let attempt = 0; attempt < 8; attempt += 1) {
    observedSlot = await waitForSlotAfter(input.connection, observedSlot, 'confirmed');
    const candidate = await buildSignedFill(input);
    if (candidate.blockhash !== first.blockhash) {
      second = candidate;
      break;
    }
  }
  if (second === undefined) {
    throw new Error('Could not obtain distinct blockhashes for competing fill transactions.');
  }
  const signatures = await Promise.all(
    [first, second].map((built) =>
      input.connection.sendRawTransaction(built.transaction.serialize(), {
        skipPreflight: true,
        maxRetries: 3,
      }),
    ),
  );
  const outcomes = await Promise.all(
    signatures.map((signature) =>
      waitForSignatureOutcome(input.connection, signature, 'finalized'),
    ),
  );
  const transactions = await Promise.all(
    signatures.map((signature) =>
      input.connection.getTransaction(signature, {
        commitment: 'finalized',
        maxSupportedTransactionVersion: 0,
      }),
    ),
  );
  const attempts = signatures.map((signature, index) => ({
    signature,
    blockhash: index === 0 ? first.blockhash : second.blockhash,
    commitment: 'finalized' as const,
    error: outcomes[index]?.error === null ? null : evidenceError(outcomes[index]?.error),
    logs: transactions[index]?.meta?.logMessages ?? [],
    computeUnitsConsumed: transactions[index]?.meta?.computeUnitsConsumed ?? null,
  }));
  const successful = attempts.filter((attempt) => attempt.error === null);
  const failed = attempts.filter((attempt) => attempt.error !== null);
  if (successful.length !== 1 || failed.length !== 1) {
    throw new Error(
      `Competing fills must produce exactly one success and one failure: ${JSON.stringify(attempts)}`,
    );
  }
  const failedAttempt = failed[0];
  if (
    failedAttempt === undefined ||
    !failedAttempt.logs.some(
      (log) =>
        log.includes('OfferAlreadyFilled') ||
        log.includes(`Error Number: ${DESK_PROGRAM_ERROR_CODE.offerAlreadyFilled}`) ||
        log.includes(
          `custom program error: 0x${DESK_PROGRAM_ERROR_CODE.offerAlreadyFilled.toString(16)}`,
        ),
    )
  ) {
    throw new Error('Competing fill loser did not fail with OfferAlreadyFilled evidence.');
  }
  return {
    attempts,
    successfulSignature: successful[0]!.signature,
    failedSignature: failedAttempt.signature,
    exactlyOneSettled: true,
  };
}

async function runP0(): Promise<void> {
  await access(programArtifact, fsConstants.R_OK).catch(() => {
    throw new Error(
      'Missing target/deploy/desk_settlement.so. Run the pinned `pnpm anchor:build` gate first.',
    );
  });
  const solanaBinDirectory = await resolveSolanaBinDirectory();
  const validatorBinary = path.join(solanaBinDirectory, 'solana-test-validator');
  const solanaBinary = path.join(solanaBinDirectory, 'solana');
  const splTokenBinary = path.join(solanaBinDirectory, 'spl-token');
  const toolchain = {
    validator: await assertToolVersion(validatorBinary, TOOLCHAIN_VERSION),
    solana: await assertToolVersion(solanaBinary, TOOLCHAIN_VERSION),
    splToken: await assertToolVersion(splTokenBinary, '5.3.0'),
  };
  const rpcPortValue = Number(process.env['DESK_LOCALNET_RPC_PORT'] ?? DEFAULT_RPC_PORT);
  if (!Number.isInteger(rpcPortValue) || rpcPortValue < 1024 || rpcPortValue > 65_000) {
    throw new Error('DESK_LOCALNET_RPC_PORT must be an unused port from 1024 through 65000.');
  }
  const rpcUrl = `http://127.0.0.1:${rpcPortValue}`;
  const benchmarkRuns = Number(
    process.env['DESK_LOCALNET_BENCHMARK_RUNS'] ?? DEFAULT_BENCHMARK_RUNS,
  );
  if (!Number.isInteger(benchmarkRuns) || benchmarkRuns < 3 || benchmarkRuns > 10) {
    throw new Error('DESK_LOCALNET_BENCHMARK_RUNS must be an integer from 3 through 10.');
  }
  const fixtures = await prepareFixtures();
  let validator = startValidator({
    validatorBinary,
    validatorPort: rpcPortValue,
    adminPath: fixtures.adminPath,
    reset: true,
  });
  let connection = new Connection(rpcUrl, 'confirmed');
  try {
    await waitForRpc(connection, validator);
    console.info('Local validator ready; funding disposable admin/maker/taker wallets.');
    await Promise.all([
      airdrop(connection, fixtures.admin.publicKey, 50),
      airdrop(connection, fixtures.maker.publicKey, 20),
      airdrop(connection, fixtures.taker.publicKey, 20),
      airdrop(connection, fixtures.unauthorizedTaker.publicKey, 5),
      ...fixtures.benchmarkTakers.map((benchmarkTaker) =>
        airdrop(connection, benchmarkTaker.publicKey, 5),
      ),
    ]);
    console.info('Creating classic test mints, source ATAs, NFTs, and Test USDC.');
    await seedTokens({ splTokenBinary, rpcUrl, fixtures });
    const genesisHash = await connection.getGenesisHash();
    const clusterGenesisHash = new PublicKey(genesisHash);
    console.info('Initializing protocol config, per-mint allowlists, maker state, and approvals.');
    const protocol = await initializeProtocol({
      connection,
      fixtures,
      clusterGenesisHash: clusterGenesisHash.toBytes(),
    });
    const approvalSignatures = await approveMakerAssets({ connection, fixtures });
    const expiryUnix = BigInt(Math.floor(Date.now() / 1000) + 3_600);
    const benchmarkOffers = await Promise.all(
      fixtures.benchmarkScenarios.map((fixture) =>
        prepareOffer({ fixture, fixtures, clusterGenesisHash, expiryUnix }),
      ),
    );
    const packetBoundaryOffer = await prepareOffer({
      fixture: fixtures.packetBoundaryScenario,
      fixtures,
      clusterGenesisHash,
      expiryUnix,
    });
    const cancelOffer = await prepareOffer({
      fixture: fixtures.cancelScenario,
      fixtures,
      clusterGenesisHash,
      expiryUnix,
    });
    const unauthorizedOffer = await prepareOffer({
      fixture: { ...fixtures.cancelScenario, label: 'unauthorized-taker' },
      fixtures,
      clusterGenesisHash,
      expiryUnix,
    });
    const expiredOffer = await prepareOffer({
      fixture: { ...fixtures.cancelScenario, label: 'expired' },
      fixtures,
      clusterGenesisHash,
      expiryUnix: BigInt(Math.floor(Date.now() / 1000) - 60),
    });
    const lateLegOffer = await prepareOffer({
      fixture: { ...fixtures.cancelScenario, label: 'late-maker-leg-rollback' },
      fixtures,
      clusterGenesisHash,
      expiryUnix,
    });
    const competitionOffer = await prepareOffer({
      fixture: fixtures.competitionScenario,
      fixtures,
      clusterGenesisHash,
      expiryUnix,
    });
    const offersRequiringLookup = [
      ...benchmarkOffers,
      packetBoundaryOffer,
      cancelOffer,
      unauthorizedOffer,
      expiredOffer,
      lateLegOffer,
      competitionOffer,
    ];
    console.info(
      `Creating, extending, activating, and freezing ${offersRequiringLookup.length} exact per-offer lookup tables.`,
    );
    const lookupEvidence: OfferLookupEvidence[] = [];
    for (const offer of offersRequiringLookup) {
      lookupEvidence.push(
        await createFrozenLookupTable({ connection, maker: fixtures.maker, offer }),
      );
    }
    const lookupFor = (offer: PreparedOffer): OfferLookupEvidence => {
      const found = lookupEvidence.find((entry) => entry.offerHash === hex(offer.offerHash));
      if (found === undefined)
        throw new Error(`Exact lookup table missing for ${offer.fixture.label}.`);
      return found;
    };

    const simulations: Array<{
      offer: PreparedOffer;
      results: readonly Awaited<ReturnType<typeof simulateFill>>[];
    }> = [];
    const packetBoundaries: PacketBoundaryEvidence[] = [];
    const simulationFailures: SimulationFailureEvidence[] = [];
    console.info(
      `Measuring N=1..4 and simulating packet-safe N=1..3 ${benchmarkRuns} times with all destination ATA and Test USDC paths included.`,
    );
    for (const offer of [...benchmarkOffers, packetBoundaryOffer]) {
      const lookup = lookupFor(offer);
      const scenario = benchmarkScenarioEvidence(offer.fixture, benchmarkRuns);
      const shape = await measureFillShape({
        connection,
        taker: offer.fixture.taker.publicKey,
        offer,
        lookupTable: lookup.reviewed,
      });
      if (shape.wireSize > shape.packetLimit) {
        packetBoundaries.push({
          outcome: 'failure',
          nftCount: offer.fixture.nftCount,
          offerHash: hex(offer.offerHash),
          scenario,
          ...shape,
          simulationUnitsConsumed: [],
          submittedResult: null,
          rejectedBeforeSimulation: true,
          reason: 'packet_limit',
          programConfigEvaluated: false,
        });
        console.info(
          `${offer.fixture.label}: rejected at ${shape.wireSize}/${shape.packetLimit} bytes before simulation`,
        );
        continue;
      }
      if (offer.fixture.nftCount === 4) {
        throw new Error('N=4 unexpectedly fit the packet; explicit boundary rejection is missing.');
      }
      const results: Awaited<ReturnType<typeof simulateFill>>[] = [];
      const failedRuns: Array<{
        run: number;
        error: string;
        logs: readonly string[];
      }> = [];
      for (let run = 0; run < benchmarkRuns; run += 1) {
        let result: Awaited<ReturnType<typeof simulateFill>>;
        try {
          result = await simulateFill({
            connection,
            taker: offer.fixture.taker,
            offer,
            lookupTable: lookup.reviewed,
          });
        } catch (error) {
          failedRuns.push({ run: run + 1, error: evidenceError(error), logs: [] });
          continue;
        }
        if (result.error !== null || result.units <= 0) {
          failedRuns.push({
            run: run + 1,
            error:
              result.error === null
                ? 'Simulation succeeded but reported zero compute units.'
                : evidenceError(result.error),
            logs: result.logs,
          });
        }
        const first = results[0];
        if (
          first !== undefined &&
          (first.built.wireSize !== result.built.wireSize ||
            first.built.staticAccountCount !== result.built.staticAccountCount ||
            first.built.lookupWritableCount !== result.built.lookupWritableCount ||
            first.built.lookupReadonlyCount !== result.built.lookupReadonlyCount)
        ) {
          throw new Error(
            `${offer.fixture.label} transaction shape changed across benchmark runs.`,
          );
        }
        results.push(result);
      }
      if (failedRuns.length > 0) {
        simulationFailures.push({
          outcome: 'failure',
          nftCount: offer.fixture.nftCount,
          offerHash: hex(offer.offerHash),
          scenario,
          ...shape,
          simulationUnitsConsumed: results.map((result) => result.units),
          submittedResult: null,
          rejectedBeforeSubmission: true,
          reason: 'simulation_failure',
          simulationFailures: failedRuns,
        });
        console.info(
          `${offer.fixture.label}: ${failedRuns.length}/${benchmarkRuns} simulation runs failed; candidate will not be submitted`,
        );
        continue;
      }
      simulations.push({ offer, results });
      const first = results[0];
      if (first === undefined) throw new Error(`${offer.fixture.label} has no simulation results.`);
      console.info(
        `${offer.fixture.label}: ${first.built.wireSize}/${first.built.packetLimit} bytes, CU [${results.map((result) => result.units).join(', ')}]`,
      );
    }
    if (!packetBoundaries.some((entry) => entry.nftCount === 4)) {
      throw new Error('N=4 packet-boundary rejection was not recorded.');
    }

    const benchmarks: BenchmarkEvidence[] = [];
    let fillsCompleted = 0;
    for (const simulation of simulations) {
      const firstSimulation = simulation.results[0];
      if (firstSimulation === undefined)
        throw new Error('Benchmark simulation evidence is missing.');
      const submissionPreState = await captureEconomicState({
        connection,
        fixtures,
        offer: simulation.offer,
      });
      assertAllDestinationAtasAbsentBeforeSubmission(
        submissionPreState,
        simulation.offer.fixture.label,
      );
      const submitted = await submitFill({
        connection,
        taker: simulation.offer.fixture.taker,
        offer: simulation.offer,
        lookupTable: lookupFor(simulation.offer).reviewed,
      });
      fillsCompleted += 1;
      await assertSettledBalances({
        connection,
        fixtures,
        scenario: simulation.offer.fixture,
        fillsCompleted,
      });
      await assertProgramAccount(
        connection,
        deriveFillReceiptPda(PROGRAM_ID, simulation.offer.offerHash).address,
        `${simulation.offer.fixture.label} fill receipt`,
      );
      benchmarks.push({
        outcome: 'success',
        nftCount: simulation.offer.fixture.nftCount,
        offerHash: hex(simulation.offer.offerHash),
        scenario: benchmarkScenarioEvidence(simulation.offer.fixture, benchmarkRuns),
        wireSize: firstSimulation.built.wireSize,
        packetLimit: firstSimulation.built.packetLimit,
        totalAccountCount:
          firstSimulation.built.staticAccountCount +
          firstSimulation.built.lookupWritableCount +
          firstSimulation.built.lookupReadonlyCount,
        staticAccountCount: firstSimulation.built.staticAccountCount,
        lookupWritableCount: firstSimulation.built.lookupWritableCount,
        lookupReadonlyCount: firstSimulation.built.lookupReadonlyCount,
        simulationUnitsConsumed: simulation.results.map((result) => result.units),
        submittedResult: {
          signature: submitted.signature,
          err: null,
          commitment: 'finalized',
          computeUnitsConsumed: submitted.units,
          allDestinationAtasAbsentBeforeSubmission: true,
        },
      });
    }

    const benchmarkOutcomes: Array<
      BenchmarkEvidence | PacketBoundaryEvidence | SimulationFailureEvidence
    > = [...benchmarks, ...packetBoundaries, ...simulationFailures].sort(
      (left, right) => left.nftCount - right.nftCount,
    );
    if (
      benchmarkOutcomes.length !== 4 ||
      benchmarkOutcomes.some((outcome, index) => outcome.nftCount !== index + 1)
    ) {
      throw new Error('Benchmark sweep did not preserve exactly one N=1..4 outcome record.');
    }
    const successfulCounts = new Set(benchmarks.map((benchmark) => benchmark.nftCount));
    let contiguousFinalizedSuccessThrough = 0;
    while (successfulCounts.has(contiguousFinalizedSuccessThrough + 1)) {
      contiguousFinalizedSuccessThrough += 1;
    }
    const failedCounts = [...packetBoundaries, ...simulationFailures]
      .map((failure) => failure.nftCount)
      .sort((left, right) => left - right);
    const firstFailureN = failedCounts[0] ?? null;
    const safeMaxCriteriaMet =
      contiguousFinalizedSuccessThrough > 0 &&
      firstFailureN === contiguousFinalizedSuccessThrough + 1 &&
      benchmarks
        .filter((benchmark) => benchmark.nftCount <= contiguousFinalizedSuccessThrough)
        .every(
          (benchmark) =>
            benchmark.simulationUnitsConsumed.length === benchmarkRuns &&
            benchmark.submittedResult.commitment === 'finalized' &&
            benchmark.submittedResult.err === null &&
            benchmark.submittedResult.allDestinationAtasAbsentBeforeSubmission,
        );
    const safeMaxRecommendation = safeMaxCriteriaMet ? contiguousFinalizedSuccessThrough : null;

    const replayOffer = benchmarkOffers[0];
    if (replayOffer === undefined) throw new Error('Replay fixture is missing.');
    const replayBefore = await captureEconomicState({ connection, fixtures, offer: replayOffer });
    const replayFailure = await submitExpectedFillFailure({
      connection,
      taker: replayOffer.fixture.taker,
      offer: replayOffer,
      lookupTable: lookupFor(replayOffer).reviewed,
      expectedName: 'OfferAlreadyFilled',
      expectedCode: DESK_PROGRAM_ERROR_CODE.offerAlreadyFilled,
    });
    const replayAfter = await captureEconomicState({ connection, fixtures, offer: replayOffer });
    assertEconomicStateUnchanged(replayBefore, replayAfter, 'Replay rejection');

    const unauthorizedBefore = await captureEconomicState({
      connection,
      fixtures,
      offer: unauthorizedOffer,
    });
    const unauthorizedBuilt = await buildUnauthorizedTakerFailureTransaction({
      connection,
      fixtures,
      offer: unauthorizedOffer,
      lookupTable: lookupFor(unauthorizedOffer).reviewed,
    });
    const unauthorizedFailure = await submitExpectedTransactionFailure({
      connection,
      transaction: unauthorizedBuilt.transaction,
      expectedName: 'UnauthorizedTaker',
      expectedCode: DESK_PROGRAM_ERROR_CODE.unauthorizedTaker,
    });
    const unauthorizedAfter = await captureEconomicState({
      connection,
      fixtures,
      offer: unauthorizedOffer,
    });
    assertEconomicStateUnchanged(
      unauthorizedBefore,
      unauthorizedAfter,
      'Unauthorized taker rejection',
    );

    const expiredBefore = await captureEconomicState({ connection, fixtures, offer: expiredOffer });
    const expiredFailure = await submitExpectedFillFailure({
      connection,
      taker: fixtures.taker,
      offer: expiredOffer,
      lookupTable: lookupFor(expiredOffer).reviewed,
      expectedName: 'OfferExpired',
      expectedCode: DESK_PROGRAM_ERROR_CODE.offerExpired,
    });
    const expiredAfter = await captureEconomicState({ connection, fixtures, offer: expiredOffer });
    assertEconomicStateUnchanged(expiredBefore, expiredAfter, 'Expired offer rejection');

    const lateLegBefore = await captureEconomicState({
      connection,
      fixtures,
      offer: lateLegOffer,
    });
    const lateLegBuilt = await buildLateMakerLegFailureTransaction({
      connection,
      fixtures,
      offer: lateLegOffer,
      lookupTable: lookupFor(lateLegOffer).reviewed,
    });
    const lateLegFailure = await submitExpectedTransactionFailure({
      connection,
      transaction: lateLegBuilt.transaction,
      expectedName: 'insufficient funds',
    });
    const lateLegAfter = await captureEconomicState({
      connection,
      fixtures,
      offer: lateLegOffer,
    });
    assertEconomicStateUnchanged(lateLegBefore, lateLegAfter, 'Late invalid maker leg rollback');

    const revokedGive = fixtures.cancelScenario.gives[0];
    if (revokedGive === undefined) throw new Error('Revoked-delegation fixture is missing.');
    const revokedSource = deriveAssociatedTokenAddress({
      owner: fixtures.maker.publicKey,
      mint: revokedGive.keypair.publicKey,
    });
    const delegationBeforeRevoke = await classicDelegationEvidence(connection, revokedSource);
    const expectedSettlementAuthority = deriveSettlementAuthorityPda(PROGRAM_ID).address.toBase58();
    if (
      delegationBeforeRevoke.delegate !== expectedSettlementAuthority ||
      BigInt(delegationBeforeRevoke.delegatedAmount) < 1n
    ) {
      throw new Error('Revoked-delegation fixture was not delegated before revoke.');
    }
    const revokeSignature = await sendLegacy({
      connection,
      payer: fixtures.maker,
      signers: [],
      instructions: [
        createClassicRevokeInstruction({
          source: revokedSource,
          owner: fixtures.maker.publicKey,
        }),
      ],
      commitment: 'finalized',
    });
    const delegationAfterRevoke = await classicDelegationEvidence(connection, revokedSource);
    if (delegationAfterRevoke.delegate !== null || delegationAfterRevoke.delegatedAmount !== '0') {
      throw new Error('Classic SPL revoke did not remove the settlement delegation.');
    }
    const revokedBefore = await captureEconomicState({ connection, fixtures, offer: cancelOffer });
    const revokedFailure = await submitExpectedFillFailure({
      connection,
      taker: fixtures.taker,
      offer: cancelOffer,
      lookupTable: lookupFor(cancelOffer).reviewed,
      expectedName: 'MissingDelegate',
      expectedCode: DESK_PROGRAM_ERROR_CODE.missingDelegate,
    });
    const revokedAfter = await captureEconomicState({ connection, fixtures, offer: cancelOffer });
    assertEconomicStateUnchanged(revokedBefore, revokedAfter, 'Revoked delegation rejection');

    const cancelSignature = await sendLegacy({
      connection,
      payer: fixtures.maker,
      signers: [],
      instructions: [
        createCancelOfferInstruction({
          programId: PROGRAM_ID,
          maker: fixtures.maker.publicKey,
          offerHash: cancelOffer.offerHash,
        }),
      ],
      commitment: 'finalized',
    });
    const cancelReceipt = deriveCancelReceiptPda(
      PROGRAM_ID,
      fixtures.maker.publicKey,
      cancelOffer.offerHash,
    ).address;
    const cancelBefore = await assertProgramAccount(connection, cancelReceipt, 'cancel receipt');
    const idempotentCancelSignature = await sendLegacy({
      connection,
      payer: fixtures.maker,
      signers: [],
      instructions: [
        createCancelOfferInstruction({
          programId: PROGRAM_ID,
          maker: fixtures.maker.publicKey,
          offerHash: cancelOffer.offerHash,
        }),
      ],
      commitment: 'finalized',
    });
    const cancelAfter = await assertProgramAccount(connection, cancelReceipt, 'cancel receipt');
    if (!Buffer.from(cancelBefore).equals(Buffer.from(cancelAfter))) {
      throw new Error('Idempotent cancellation changed the original receipt.');
    }
    const cancelledBefore = await captureEconomicState({
      connection,
      fixtures,
      offer: cancelOffer,
    });
    const cancelledFill = await submitExpectedFillFailure({
      connection,
      taker: fixtures.taker,
      offer: cancelOffer,
      lookupTable: lookupFor(cancelOffer).reviewed,
      expectedName: 'OfferCancelled',
      expectedCode: DESK_PROGRAM_ERROR_CODE.offerCancelled,
    });
    const cancelledAfter = await captureEconomicState({ connection, fixtures, offer: cancelOffer });
    assertEconomicStateUnchanged(cancelledBefore, cancelledAfter, 'Cancelled offer rejection');
    if (
      !(await accountAbsent(
        connection,
        deriveFillReceiptPda(PROGRAM_ID, cancelOffer.offerHash).address,
      ))
    ) {
      throw new Error('Cancelled offer unexpectedly created a fill receipt.');
    }
    const cancelledTarget = fixtures.cancelScenario.target.keypair.publicKey;
    await assertTokenAmount(
      connection,
      deriveAssociatedTokenAddress({ owner: fixtures.taker.publicKey, mint: cancelledTarget }),
      1n,
      'cancelled target source',
    );
    const cancelledGive = fixtures.cancelScenario.gives[0];
    if (cancelledGive === undefined) throw new Error('Cancelled give fixture is missing.');
    await assertTokenAmount(
      connection,
      deriveAssociatedTokenAddress({
        owner: fixtures.maker.publicKey,
        mint: cancelledGive.keypair.publicKey,
      }),
      1n,
      'cancelled give source',
    );

    const competitionBefore = await captureEconomicState({
      connection,
      fixtures,
      offer: competitionOffer,
    });
    const competingFill = await submitCompetingDoubleFill({
      connection,
      taker: fixtures.taker,
      offer: competitionOffer,
      lookupTable: lookupFor(competitionOffer).reviewed,
    });
    fillsCompleted += 1;
    const competitionAfter = await captureEconomicState({
      connection,
      fixtures,
      offer: competitionOffer,
    });
    if (!competitionAfter.fillReceipt.exists) {
      throw new Error('Competing fill did not leave exactly one fill receipt.');
    }
    await assertSettledBalances({
      connection,
      fixtures,
      scenario: competitionOffer.fixture,
      fillsCompleted,
    });

    const beforeRestartSlot = await connection.getSlot('finalized');
    console.info('Gracefully restarting the validator and verifying ledger persistence.');
    await stopValidator(validator);
    validator = startValidator({
      validatorBinary,
      validatorPort: rpcPortValue,
      adminPath: fixtures.adminPath,
      reset: false,
    });
    connection = new Connection(rpcUrl, 'confirmed');
    await waitForRpc(connection, validator);
    // RPC can be reachable before the restarted validator has replayed past
    // the pre-shutdown root. Read finalized lifecycle state only after it has.
    const afterRestartSlot = await waitForSlotAfter(connection, beforeRestartSlot, 'finalized');
    await assertProgramAccount(
      connection,
      deriveProtocolConfigPda(PROGRAM_ID).address,
      'protocol config after restart',
    );
    await assertProgramAccount(connection, cancelReceipt, 'cancel receipt after restart');
    for (const { offer } of simulations) {
      await assertProgramAccount(
        connection,
        deriveFillReceiptPda(PROGRAM_ID, offer.offerHash).address,
        `${offer.fixture.label} fill receipt after restart`,
      );
    }
    await assertProgramAccount(
      connection,
      deriveFillReceiptPda(PROGRAM_ID, competitionOffer.offerHash).address,
      'competing fill receipt after restart',
    );
    await assertSettledBalances({
      connection,
      fixtures,
      scenario: replayOffer.fixture,
      fillsCompleted,
    });

    const allowlistAddresses = fixtures.allNfts.map((nft) =>
      deriveAllowlistEntryPda(
        PROGRAM_ID,
        AllowlistKind.Mint,
        nft.keypair.publicKey,
      ).address.toBase58(),
    );
    console.info('Running read-only verification against the restarted finalized deployment.');
    const localDeploymentVerification = await verifyLocalnetDeployment({
      rpc: new HttpFinalizedRpcClient(rpcUrl),
      genesisHash,
      programId: PROGRAM_ID.toBase58(),
      admin: fixtures.admin.publicKey.toBase58(),
      usdcMint: fixtures.usdc.keypair.publicKey.toBase58(),
      usdcDecimals: USDC_DECIMALS,
      maxGiveNfts: 2,
      allowlistedMints: fixtures.allNfts.map((nft) => nft.keypair.publicKey.toBase58()),
      programArtifactPath: programArtifact,
      idlPath: idlArtifact,
    });
    const report = {
      schemaVersion: 3,
      generatedAt: new Date().toISOString(),
      source: {
        programArtifactSha256: createHash('sha256')
          .update(await readFile(programArtifact))
          .digest('hex'),
      },
      toolchain,
      cluster: { rpcUrl, genesisHash, beforeRestartSlot, afterRestartSlot },
      program: {
        programId: PROGRAM_ID.toBase58(),
        config: deriveProtocolConfigPda(PROGRAM_ID).address.toBase58(),
        configuredMaxGiveNfts: 2,
        measurementCandidateRange: [1, 2, 3],
        packetBoundaryProbeN: 4,
        safeMaxRecommendation,
        safeMaxRecommendationScope: 'local_test_candidate_only',
        productionConfigurationChangedByHarness: false,
        localSeededConfigurationAlignedWithRecommendation: safeMaxRecommendation === 2,
        feeBps: 0,
        usdcMint: fixtures.usdc.keypair.publicKey.toBase58(),
        allowlistAddresses,
        configSignature: protocol.configSignature,
        allowlistSignatures: protocol.allowlistSignatures,
        makerStateSignature: protocol.makerStateSignature,
      },
      disposableWallets: {
        maker: fixtures.maker.publicKey.toBase58(),
        taker: fixtures.taker.publicKey.toBase58(),
        unauthorizedTaker: fixtures.unauthorizedTaker.publicKey.toBase58(),
        isolatedBenchmarkTakerCount: fixtures.benchmarkTakers.length,
      },
      createEvidence: { approvalSignatures },
      lookupTables: lookupEvidence.map(
        ({ offerHash, address, addressCount, frozen, commitment, lifecycleSignatures }) => ({
          offerHash,
          address,
          addressCount,
          frozen,
          commitment,
          lifecycleSignatures,
        }),
      ),
      benchmarkPolicy: {
        repeatedNativeRunsPerN: benchmarkRuns,
        candidateOnly: true,
        isolatedDisposableTakerPerBenchmarkN: true,
        allDestinationAtasAbsentBeforeEachSubmittedBenchmark: true,
        submitsOnlyCandidatesWhoseRepeatedSimulationsAllSucceeded: true,
        requiresFinalizedExecutionForSafeMax: true,
        requiresImmediateFirstFailureBoundaryForSafeMax: true,
        contiguousFinalizedSuccessThrough,
        firstFailureN,
        safeMaxCriteriaMet,
        packetBoundaryFailureIsTransportLevel: true,
        packetBoundaryDoesNotExecuteOrEvaluateProgramConfig: true,
      },
      benchmarkOutcomes,
      successfulBenchmarks: benchmarks,
      packetBoundaries,
      simulationFailures,
      negativeCases: {
        allExpectedFailuresSubmittedAndFinalized: true,
        replay: {
          failure: replayFailure,
          before: replayBefore,
          after: replayAfter,
          economicStateUnchanged: true,
        },
        unauthorizedTaker: {
          canonicalTaker: fixtures.taker.publicKey.toBase58(),
          transactionTaker: fixtures.unauthorizedTaker.publicKey.toBase58(),
          wireSize: unauthorizedBuilt.wireSize,
          packetLimit: SOLANA_PACKET_DATA_SIZE,
          failure: unauthorizedFailure,
          before: unauthorizedBefore,
          after: unauthorizedAfter,
          economicStateUnchanged: true,
        },
        expiredOffer: {
          failure: expiredFailure,
          before: expiredBefore,
          after: expiredAfter,
          economicStateUnchanged: true,
        },
        lateInvalidMakerLegRollback: {
          failure: lateLegFailure,
          wireSize: lateLegBuilt.wireSize,
          packetLimit: SOLANA_PACKET_DATA_SIZE,
          failingInstructionIndex: lateLegBuilt.failingInstructionIndex,
          failurePosition: 'after_atomic_fill_instruction',
          before: lateLegBefore,
          after: lateLegAfter,
          allEarlierNftUsdcAndReceiptEffectsRolledBack: true,
        },
        revokedDelegation: {
          revokeSignature,
          revokeCommitment: 'finalized',
          source: revokedSource.toBase58(),
          delegationBeforeRevoke,
          delegationAfterRevoke,
          failure: revokedFailure,
          beforeFailedFill: revokedBefore,
          afterFailedFill: revokedAfter,
          economicStateUnchanged: true,
        },
        cancellation: {
          cancelSignature,
          idempotentCancelSignature,
          commitment: 'finalized',
          failure: cancelledFill,
          beforeFailedFill: cancelledBefore,
          afterFailedFill: cancelledAfter,
          economicStateUnchanged: true,
        },
        competingDoubleFill: {
          ...competingFill,
          before: competitionBefore,
          after: competitionAfter,
          exactlyOneFillReceipt: true,
          exactlyOneEconomicSettlement: true,
        },
      },
      localDeploymentVerification,
      restart: { preserved: true },
    };
    const serializedReport = `${JSON.stringify(report, null, 2)}\n`;
    await writeFile(reportPath, serializedReport, 'utf8');
    if (safeMaxRecommendation !== 2) {
      throw new Error(
        `Native evidence did not justify the seeded local max_give_nfts=2; observed recommendation ${String(safeMaxRecommendation)}.`,
      );
    }
    const summary = createSanitizedLocalnetSummary(
      report,
      createHash('sha256').update(serializedReport).digest('hex'),
    );
    await writeFileAtomically(sanitizedSummaryPath, `${JSON.stringify(summary, null, 2)}\n`);
    console.info(
      `P0 local-validator harness passed. Evidence: ${path.relative(repositoryRoot, reportPath)}; sanitized: ${path.relative(repositoryRoot, sanitizedSummaryPath)}`,
    );
  } catch (error) {
    const tail = validator.output().trim().slice(-8_000);
    throw new Error(
      `${errorMessage(error)}${tail.length === 0 ? '' : `\nValidator tail:\n${tail}`}`,
    );
  } finally {
    await stopValidator(validator);
  }
}

runP0().catch((error: unknown) => {
  console.error(errorMessage(error));
  process.exitCode = 1;
});
