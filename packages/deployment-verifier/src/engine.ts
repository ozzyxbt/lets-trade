import { PublicKey } from '@solana/web3.js';

import { anchorDiscriminator, bytesEqual, encodeBase58, sha256 } from './bytes.js';
import {
  DeploymentExpectationSchema,
  type DeploymentExpectation,
  type ExpectedAllowlistEntry,
} from './config.js';
import {
  ALLOWLIST_ENTRY_SIZE,
  BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
  CLASSIC_SPL_TOKEN_PROGRAM_ID,
  KNOWN_CAPABILITIES,
  REQUIRED_IDL_INSTRUCTIONS,
  SYSTEM_PROGRAM_ID,
} from './constants.js';
import {
  decodeAllowlistEntry,
  decodeClassicSplMint,
  decodeProtocolConfig,
  decodeUpgradeableProgram,
  decodeUpgradeableProgramData,
  type AllowlistEntryAccount,
  type ClassicSplMint,
  type ProtocolConfigAccount,
  type UpgradeableProgram,
  type UpgradeableProgramData,
} from './decoders.js';
import {
  DeploymentEvidenceSchema,
  type DeploymentEvidence,
  type VerificationCheck,
} from './evidence.js';
import type {
  FinalizedAccountSnapshot,
  FinalizedProgramAccountsSnapshot,
  FinalizedRpcClient,
  RpcAccount,
} from './rpc.js';

export type DeploymentArtifacts = Readonly<{
  artifactBytes?: Uint8Array;
  idl?: unknown;
  idlBytes?: Uint8Array;
}>;

export type DeploymentSnapshot = Readonly<{
  observedAt: string;
  genesisHash: string;
  allowlistFirst: FinalizedProgramAccountsSnapshot;
  coreFirst: FinalizedAccountSnapshot;
  allowlistLast: FinalizedProgramAccountsSnapshot;
  coreLast: FinalizedAccountSnapshot;
  finalizedBlockTime: bigint | null;
}>;

export type VerifyDeploymentInput = Readonly<{
  rpc: FinalizedRpcClient;
  expected: DeploymentExpectation;
  artifactBytes?: Uint8Array;
  idl?: unknown;
  idlBytes?: Uint8Array;
  observedAt?: string;
}>;

type DerivedAddresses = Readonly<{
  program: string;
  programData: string;
  config: string;
  configBump: number;
  usdcMint: string;
}>;

function pda(
  programId: PublicKey,
  seeds: readonly Uint8Array[],
): Readonly<{ address: string; bump: number }> {
  const [address, bump] = PublicKey.findProgramAddressSync([...seeds], programId);
  return { address: address.toBase58(), bump };
}

function deriveAddresses(expected: DeploymentExpectation): DerivedAddresses {
  const program = new PublicKey(expected.programId);
  const programData = pda(BPF_LOADER_UPGRADEABLE_PROGRAM_ID, [program.toBytes()]);
  const config = pda(program, [new TextEncoder().encode('config')]);
  return {
    program: expected.programId,
    programData: programData.address,
    config: config.address,
    configBump: config.bump,
    usdcMint: expected.usdcMint,
  };
}

function deriveAllowlistAddress(
  programId: string,
  entry: Pick<ExpectedAllowlistEntry, 'kind' | 'key'>,
): Readonly<{ address: string; bump: number }> {
  return pda(new PublicKey(programId), [
    new TextEncoder().encode('allow'),
    Uint8Array.of(entry.kind),
    new PublicKey(entry.key).toBytes(),
  ]);
}

function sameAccount(left: RpcAccount | null, right: RpcAccount | null): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.owner === right.owner &&
    left.executable === right.executable &&
    bytesEqual(left.data, right.data)
  );
}

function sameCore(left: FinalizedAccountSnapshot, right: FinalizedAccountSnapshot): boolean {
  return (
    left.accounts.length === right.accounts.length &&
    left.accounts.every((account, index) => sameAccount(account, right.accounts[index] ?? null))
  );
}

function normalizedProgramAccounts(
  value: FinalizedProgramAccountsSnapshot,
): readonly Readonly<{ address: string; owner: string; executable: boolean; dataHash: string }>[] {
  return value.accounts
    .map(({ address, account }) => ({
      address,
      owner: account.owner,
      executable: account.executable,
      dataHash: sha256(account.data),
    }))
    .sort((left, right) => left.address.localeCompare(right.address));
}

function sameProgramAccounts(
  left: FinalizedProgramAccountsSnapshot,
  right: FinalizedProgramAccountsSnapshot,
): boolean {
  return (
    JSON.stringify(normalizedProgramAccounts(left)) ===
    JSON.stringify(normalizedProgramAccounts(right))
  );
}

function scalar(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return (
    JSON.stringify(value, (_key, nested) =>
      typeof nested === 'bigint' ? nested.toString() : nested,
    ) ?? String(value)
  );
}

function check(
  checks: VerificationCheck[],
  id: string,
  passed: boolean,
  expected: unknown,
  observed: unknown,
  message: string,
): void {
  checks.push({ id, passed, expected: scalar(expected), observed: scalar(observed), message });
}

function decodeOrNull<T>(
  checks: VerificationCheck[],
  id: string,
  account: RpcAccount | null | undefined,
  decode: (bytes: Uint8Array) => T,
): T | null {
  if (account === null || account === undefined) {
    check(
      checks,
      id,
      false,
      'present and exactly decodable',
      null,
      'Required finalized account is missing.',
    );
    return null;
  }
  try {
    const value = decode(account.data);
    check(
      checks,
      id,
      true,
      'present and exactly decodable',
      'decoded',
      'Account layout decoded exactly.',
    );
    return value;
  } catch {
    check(
      checks,
      id,
      false,
      'present and exactly decodable',
      'invalid',
      'Account layout or discriminator is invalid.',
    );
    return null;
  }
}

function instructionDiscriminator(name: string): readonly number[] {
  const bytes = new TextEncoder().encode(`global:${name}`);
  const hash = new Uint8Array(Buffer.from(sha256(bytes), 'hex'));
  return [...hash.subarray(0, 8)];
}

function validateIdl(
  checks: VerificationCheck[],
  idl: unknown,
  idlBytes: Uint8Array | undefined,
  expectedProgramId: string,
): string | null {
  if (idlBytes === undefined || idlBytes.length === 0) {
    check(
      checks,
      'artifact.idl.raw-present',
      false,
      'non-empty raw IDL bytes',
      null,
      'Exact raw IDL file bytes are required.',
    );
  } else {
    check(
      checks,
      'artifact.idl.raw-present',
      true,
      'non-empty raw IDL bytes',
      idlBytes.length,
      'Exact raw IDL file bytes were supplied.',
    );
  }
  if (idl === undefined) {
    check(
      checks,
      'artifact.idl.present',
      false,
      'provided',
      null,
      'A local Anchor IDL is required.',
    );
    return null;
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(idl);
  } catch {
    check(
      checks,
      'artifact.idl.present',
      false,
      'JSON value',
      'invalid',
      'Local IDL is not JSON-serializable.',
    );
    return null;
  }
  if (serialized.length === 0) {
    check(checks, 'artifact.idl.present', false, 'non-empty JSON', 'empty', 'Local IDL is empty.');
    return null;
  }
  check(
    checks,
    'artifact.idl.present',
    true,
    'provided',
    'provided',
    'Local Anchor IDL was supplied.',
  );
  const hash = idlBytes === undefined || idlBytes.length === 0 ? null : sha256(idlBytes);
  if (idlBytes !== undefined && idlBytes.length > 0) {
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(idlBytes)) as unknown;
    } catch {
      check(
        checks,
        'artifact.idl.raw-json',
        false,
        'UTF-8 JSON',
        'invalid',
        'Raw IDL bytes are not valid UTF-8 JSON.',
      );
      return hash;
    }
    const sameDocument = JSON.stringify(parsedRaw) === serialized;
    check(
      checks,
      'artifact.idl.raw-json',
      sameDocument,
      'same parsed IDL document',
      sameDocument ? 'matched' : 'mismatch',
      'Raw IDL bytes must parse to the supplied IDL document.',
    );
  }
  if (typeof idl !== 'object' || idl === null || Array.isArray(idl)) {
    check(
      checks,
      'artifact.idl.shape',
      false,
      'Anchor IDL object',
      typeof idl,
      'Local IDL shape is invalid.',
    );
    return hash;
  }
  const record = idl as Record<string, unknown>;
  check(
    checks,
    'artifact.idl.address',
    record.address === expectedProgramId,
    expectedProgramId,
    record.address,
    'IDL address must bind to the configured program.',
  );
  const metadata =
    typeof record.metadata === 'object' &&
    record.metadata !== null &&
    !Array.isArray(record.metadata)
      ? (record.metadata as Record<string, unknown>)
      : null;
  check(
    checks,
    'artifact.idl.name',
    metadata?.name === 'deskSettlement' || metadata?.name === 'desk_settlement',
    'deskSettlement',
    metadata?.name,
    'IDL metadata must identify the Desk settlement program.',
  );

  const instructions = Array.isArray(record.instructions) ? record.instructions : [];
  const instructionRecords = instructions.filter(
    (value): value is Record<string, unknown> =>
      typeof value === 'object' && value !== null && !Array.isArray(value),
  );
  const instructionNames = instructionRecords
    .map((value) => value.name)
    .filter((value): value is string => typeof value === 'string')
    .sort();
  const requiredNames = [...REQUIRED_IDL_INSTRUCTIONS].sort();
  check(
    checks,
    'artifact.idl.instructions',
    JSON.stringify(instructionNames) === JSON.stringify(requiredNames),
    requiredNames,
    instructionNames,
    'IDL must expose exactly the audited V1 instruction names.',
  );
  const discriminatorsValid = instructionRecords.every((value) => {
    if (
      typeof value.name !== 'string' ||
      !requiredNames.includes(value.name as (typeof requiredNames)[number])
    ) {
      return false;
    }
    return (
      JSON.stringify(value.discriminator) === JSON.stringify(instructionDiscriminator(value.name))
    );
  });
  check(
    checks,
    'artifact.idl.instruction-discriminators',
    discriminatorsValid && instructionRecords.length === requiredNames.length,
    'Anchor global discriminators',
    discriminatorsValid ? 'matched' : 'mismatch',
    'IDL instruction discriminators must correlate with their Anchor names.',
  );

  const accounts = Array.isArray(record.accounts) ? record.accounts : [];
  const protocolConfig = accounts.find(
    (value) =>
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      (value as Record<string, unknown>).name === 'ProtocolConfig',
  ) as Record<string, unknown> | undefined;
  const protocolDiscriminator = [...anchorDiscriminator('ProtocolConfig')];
  check(
    checks,
    'artifact.idl.protocol-config-discriminator',
    protocolConfig !== undefined &&
      JSON.stringify(protocolConfig.discriminator) === JSON.stringify(protocolDiscriminator),
    protocolDiscriminator,
    protocolConfig?.discriminator,
    'Declared ProtocolConfig discriminator must match Anchor derivation.',
  );
  return hash;
}

function observedAllowlistIdentity(value: AllowlistEntryAccount): string {
  return `${value.kind}:${value.key}:${value.capabilities}:${String(value.active)}`;
}

export function evaluateDeployment(
  snapshot: DeploymentSnapshot,
  expectation: DeploymentExpectation,
  artifacts: DeploymentArtifacts = {},
): DeploymentEvidence {
  const expected = DeploymentExpectationSchema.parse(expectation);
  const checks: VerificationCheck[] = [];
  const addresses = deriveAddresses(expected);
  const slots = [
    snapshot.allowlistFirst.slot,
    snapshot.coreFirst.slot,
    snapshot.allowlistLast.slot,
    snapshot.coreLast.slot,
  ];
  const monotonic = slots.every((slot, index) => index === 0 || slot >= slots[index - 1]!);
  check(
    checks,
    'rpc.finalized-window-order',
    monotonic,
    'nondecreasing finalized slots',
    slots,
    'Stable reads must advance monotonically.',
  );
  check(
    checks,
    'rpc.core-stable',
    sameCore(snapshot.coreFirst, snapshot.coreLast),
    'byte-identical closing read',
    sameCore(snapshot.coreFirst, snapshot.coreLast) ? 'stable' : 'changed',
    'Core deployment accounts must remain unchanged across the finalized read window.',
  );
  check(
    checks,
    'rpc.allowlist-stable',
    sameProgramAccounts(snapshot.allowlistFirst, snapshot.allowlistLast),
    'byte-identical closing enumeration',
    sameProgramAccounts(snapshot.allowlistFirst, snapshot.allowlistLast) ? 'stable' : 'changed',
    'Allowlist enumeration must remain unchanged across the finalized read window.',
  );
  check(
    checks,
    'rpc.block-time',
    snapshot.finalizedBlockTime !== null,
    'block time for closing finalized slot',
    snapshot.finalizedBlockTime,
    'Closing finalized slot must have an observed block time.',
  );
  check(
    checks,
    'cluster.genesis',
    snapshot.genesisHash === expected.genesisHash,
    expected.genesisHash,
    snapshot.genesisHash,
    'RPC genesis hash must match the configured cluster.',
  );

  const [programAccount, programDataAccount, configAccount, usdcAccount] =
    snapshot.coreLast.accounts;
  check(
    checks,
    'program.account-owner-executable',
    programAccount?.owner === BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58() &&
      programAccount.executable,
    `${BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58()}; executable=true`,
    programAccount === null || programAccount === undefined
      ? null
      : `${programAccount.owner}; executable=${String(programAccount.executable)}`,
    'Program account must be executable and owned by the upgradeable loader.',
  );
  const program = decodeOrNull<UpgradeableProgram>(
    checks,
    'program.account-layout',
    programAccount,
    decodeUpgradeableProgram,
  );
  if (program !== null) {
    check(
      checks,
      'program.programdata-link',
      program.programDataAddress === addresses.programData,
      addresses.programData,
      program.programDataAddress,
      'Program must link to its derived ProgramData address.',
    );
  }

  check(
    checks,
    'programdata.account-owner-executable',
    programDataAccount?.owner === BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58() &&
      !programDataAccount.executable,
    `${BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58()}; executable=false`,
    programDataAccount === null || programDataAccount === undefined
      ? null
      : `${programDataAccount.owner}; executable=${String(programDataAccount.executable)}`,
    'ProgramData must be non-executable and upgradeable-loader owned.',
  );
  const programData = decodeOrNull<UpgradeableProgramData>(
    checks,
    'programdata.account-layout',
    programDataAccount,
    decodeUpgradeableProgramData,
  );
  if (programData !== null) {
    check(
      checks,
      'programdata.upgrade-authority',
      programData.upgradeAuthority === expected.upgradeAuthority,
      expected.upgradeAuthority,
      programData.upgradeAuthority,
      'ProgramData authority must match the explicit deployment expectation.',
    );
    check(
      checks,
      'programdata.slot-bound',
      programData.lastDeployOrUpgradeSlot <= snapshot.coreLast.slot,
      `<=${snapshot.coreLast.slot.toString()}`,
      programData.lastDeployOrUpgradeSlot,
      'Loader last-deploy-or-upgrade slot cannot exceed the observed finalized slot.',
    );
    if (expected.upgradeAuthority !== null) {
      check(
        checks,
        'programdata.authority-is-admin',
        expected.upgradeAuthority === expected.admin,
        expected.admin,
        expected.upgradeAuthority,
        'Mutable V1 deployment authority must be the configured protocol admin.',
      );
    }
  }

  const artifactBytes = artifacts.artifactBytes;
  check(
    checks,
    'artifact.program.present',
    artifactBytes !== undefined && artifactBytes.length > 0,
    'non-empty local .so bytes',
    artifactBytes === undefined ? null : artifactBytes.length,
    'Exact local program artifact bytes are required.',
  );
  if (artifactBytes !== undefined && artifactBytes.length > 0 && programData !== null) {
    const prefixMatches =
      programData.programBytes.length >= artifactBytes.length &&
      bytesEqual(programData.programBytes.subarray(0, artifactBytes.length), artifactBytes);
    const paddingIsZero = programData.programBytes
      .subarray(Math.min(artifactBytes.length, programData.programBytes.length))
      .every((value) => value === 0);
    check(
      checks,
      'artifact.program-prefix',
      prefixMatches,
      sha256(artifactBytes),
      prefixMatches ? sha256(artifactBytes) : 'mismatch',
      'Deployed ProgramData ELF prefix must equal the exact local .so bytes.',
    );
    check(
      checks,
      'artifact.program-padding',
      paddingIsZero,
      'zero-only loader capacity tail',
      paddingIsZero ? 'zero-only' : 'non-zero bytes',
      'Bytes after the local ELF must be loader capacity padding only.',
    );
  }
  const idlHash = validateIdl(checks, artifacts.idl, artifacts.idlBytes, expected.programId);

  check(
    checks,
    'config.account-owner-executable',
    configAccount?.owner === expected.programId && !configAccount.executable,
    `${expected.programId}; executable=false`,
    configAccount === null || configAccount === undefined
      ? null
      : `${configAccount.owner}; executable=${String(configAccount.executable)}`,
    'ProtocolConfig must be non-executable and program-owned.',
  );
  const config = decodeOrNull<ProtocolConfigAccount>(
    checks,
    'config.account-layout',
    configAccount,
    decodeProtocolConfig,
  );
  if (config !== null) {
    check(
      checks,
      'config.admin',
      config.admin === expected.admin,
      expected.admin,
      config.admin,
      'ProtocolConfig admin must match exactly.',
    );
    check(
      checks,
      'config.paused',
      config.paused === false,
      false,
      config.paused,
      'Protocol must be unpaused for release verification.',
    );
    check(checks, 'config.fee-bps', config.feeBps === 0, 0, config.feeBps, 'V1 fee must be zero.');
    check(
      checks,
      'config.usdc-mint',
      config.usdcMint === expected.usdcMint,
      expected.usdcMint,
      config.usdcMint,
      'ProtocolConfig USDC mint must match.',
    );
    check(
      checks,
      'config.genesis-rpc',
      config.clusterGenesisHash === snapshot.genesisHash,
      snapshot.genesisHash,
      config.clusterGenesisHash,
      'Stored genesis hash must bind directly to the observed RPC genesis hash.',
    );
    check(
      checks,
      'config.genesis-expected',
      config.clusterGenesisHash === expected.genesisHash,
      expected.genesisHash,
      config.clusterGenesisHash,
      'Stored genesis hash must match deployment expectation.',
    );
    check(
      checks,
      'config.token-program-count',
      config.allowedTokenProgramCount === 1,
      1,
      config.allowedTokenProgramCount,
      'V1 must enable exactly one token program.',
    );
    check(
      checks,
      'config.token-program-slot-0',
      config.allowedTokenPrograms[0] === expected.allowedTokenPrograms[0],
      expected.allowedTokenPrograms[0],
      config.allowedTokenPrograms[0],
      'V1 slot zero must be classic SPL Token.',
    );
    check(
      checks,
      'config.token-program-slot-1',
      config.allowedTokenPrograms[1] === SYSTEM_PROGRAM_ID.toBase58(),
      SYSTEM_PROGRAM_ID.toBase58(),
      config.allowedTokenPrograms[1],
      'Unused token-program slot must be zero-filled.',
    );
    check(
      checks,
      'config.max-give-nfts',
      config.maxGiveNfts === expected.maxGiveNfts,
      expected.maxGiveNfts,
      config.maxGiveNfts,
      'Onchain basket limit must match the release expectation.',
    );
    check(
      checks,
      'config.bump',
      config.bump === addresses.configBump,
      addresses.configBump,
      config.bump,
      'ProtocolConfig bump must match its PDA.',
    );
  }

  check(
    checks,
    'usdc.account-owner-executable',
    usdcAccount?.owner === CLASSIC_SPL_TOKEN_PROGRAM_ID.toBase58() && !usdcAccount.executable,
    `${CLASSIC_SPL_TOKEN_PROGRAM_ID.toBase58()}; executable=false`,
    usdcAccount === null || usdcAccount === undefined
      ? null
      : `${usdcAccount.owner}; executable=${String(usdcAccount.executable)}`,
    'Configured USDC mint must be a classic SPL Token mint.',
  );
  const usdcMint = decodeOrNull<ClassicSplMint>(
    checks,
    'usdc.account-layout',
    usdcAccount,
    decodeClassicSplMint,
  );
  if (usdcMint !== null) {
    check(
      checks,
      'usdc.initialized',
      usdcMint.initialized,
      true,
      usdcMint.initialized,
      'Configured USDC mint must be initialized.',
    );
    check(
      checks,
      'usdc.decimals',
      usdcMint.decimals === expected.usdcDecimals,
      expected.usdcDecimals,
      usdcMint.decimals,
      'USDC decimals must match the explicit expectation.',
    );
    check(
      checks,
      'usdc.fungible-supply',
      usdcMint.supply > 1n && usdcMint.decimals > 0,
      'supply>1 and decimals>0',
      `supply=${usdcMint.supply.toString()};decimals=${usdcMint.decimals}`,
      'USDC mint must have a fungible, non-NFT-like supply.',
    );
  }
  check(
    checks,
    'usdc.classification',
    true,
    expected.usdcClassification,
    expected.usdcClassification,
    'USDC classification is an explicit release declaration, not inferred from symbol metadata.',
  );
  check(
    checks,
    'usdc.provenance',
    expected.usdcClassification === 'test' || expected.usdcProvenance !== null,
    expected.usdcClassification === 'test' ? 'not claimed' : 'pinned Circle source and mint',
    expected.usdcProvenance === null
      ? null
      : `${expected.usdcProvenance.sourceUrl}#${expected.usdcProvenance.mint}`,
    expected.usdcClassification === 'test'
      ? 'Test mint makes no Circle provenance claim.'
      : 'Pinned provenance is recorded; the verifier does not independently fetch or attest Circle documentation.',
  );

  const observedAllowlist: Array<AllowlistEntryAccount & { address: string }> = [];
  let allowlistLayoutsValid = true;
  for (const candidate of snapshot.allowlistLast.accounts) {
    if (candidate.account.owner !== expected.programId || candidate.account.executable) {
      allowlistLayoutsValid = false;
      continue;
    }
    try {
      observedAllowlist.push({
        address: candidate.address,
        ...decodeAllowlistEntry(candidate.account.data),
      });
    } catch {
      allowlistLayoutsValid = false;
    }
  }
  check(
    checks,
    'allowlist.all-layouts',
    allowlistLayoutsValid,
    'all discriminator matches exact, program-owned, non-executable 77-byte accounts',
    allowlistLayoutsValid ? 'valid' : 'invalid match found',
    'Every discriminator-matching program account must have the exact AllowlistEntry layout.',
  );

  let pdaAndPolicyValid = true;
  for (const entry of observedAllowlist) {
    const derived = deriveAllowlistAddress(expected.programId, entry as ExpectedAllowlistEntry);
    if (
      entry.address !== derived.address ||
      entry.bump !== derived.bump ||
      entry.addedBy !== expected.admin ||
      (entry.capabilities & ~KNOWN_CAPABILITIES) !== 0 ||
      (entry.active && (entry.capabilities & 1) !== 1)
    ) {
      pdaAndPolicyValid = false;
    }
  }
  check(
    checks,
    'allowlist.pda-policy',
    pdaAndPolicyValid,
    'derived PDA+bump, admin provenance, known bits, active classic capability',
    pdaAndPolicyValid ? 'matched' : 'mismatch',
    'Every enumerated allowlist entry must satisfy V1 PDA and capability policy.',
  );
  const expectedSet = expected.allowlist
    .map((entry) => `${entry.kind}:${entry.key}:${entry.capabilities}:${String(entry.active)}`)
    .sort();
  const observedSet = observedAllowlist.map(observedAllowlistIdentity).sort();
  check(
    checks,
    'allowlist.expected-nonempty',
    expected.allowlist.length > 0,
    'at least one explicitly expected entry',
    expected.allowlist.length,
    'A release cannot pass without an explicit allowlist expectation.',
  );
  check(
    checks,
    'allowlist.exact-set',
    JSON.stringify(expectedSet) === JSON.stringify(observedSet),
    expectedSet,
    observedSet,
    'Stable discriminator enumeration must equal the complete configured allowlist set.',
  );

  const evidence = {
    schemaVersion: 1 as const,
    verifier: '@desk/deployment-verifier' as const,
    observedAt: snapshot.observedAt,
    cluster: expected.cluster,
    programId: expected.programId,
    usdcClassification: expected.usdcClassification,
    usdcProvenance: expected.usdcProvenance,
    finalizedSlot: snapshot.coreLast.slot.toString(),
    finalizedSlotRange: {
      first: snapshot.allowlistFirst.slot.toString(),
      last: snapshot.coreLast.slot.toString(),
    },
    finalizedBlockTime: snapshot.finalizedBlockTime?.toString() ?? null,
    passed: checks.every((value) => value.passed),
    checks,
    observed: {
      genesisHash: snapshot.genesisHash,
      program:
        programData === null
          ? null
          : {
              programDataAddress: addresses.programData,
              upgradeAuthority: programData.upgradeAuthority,
              lastDeployOrUpgradeSlot: programData.lastDeployOrUpgradeSlot.toString(),
              deployedProgramBytesLength: programData.programBytes.length,
              deployedProgramBytesSha256: sha256(programData.programBytes),
            },
      protocolConfig: config,
      usdcMint:
        usdcMint === null
          ? null
          : {
              supply: usdcMint.supply.toString(),
              decimals: usdcMint.decimals,
              initialized: usdcMint.initialized,
            },
      allowlist: observedAllowlist.map((entry) => ({
        address: entry.address,
        kind: entry.kind as 0 | 1,
        key: entry.key,
        capabilities: entry.capabilities,
        active: entry.active,
        addedBy: entry.addedBy,
        bump: entry.bump,
      })),
      artifacts: {
        localProgramBytesLength:
          artifactBytes === undefined || artifactBytes.length === 0 ? null : artifactBytes.length,
        localProgramBytesSha256:
          artifactBytes === undefined || artifactBytes.length === 0 ? null : sha256(artifactBytes),
        idlSha256: idlHash,
      },
    },
  };
  return DeploymentEvidenceSchema.parse(evidence);
}

function failedObservationEvidence(
  expected: DeploymentExpectation,
  observedAt: string,
): DeploymentEvidence {
  return DeploymentEvidenceSchema.parse({
    schemaVersion: 1,
    verifier: '@desk/deployment-verifier',
    observedAt,
    cluster: expected.cluster,
    programId: expected.programId,
    usdcClassification: expected.usdcClassification,
    usdcProvenance: expected.usdcProvenance,
    finalizedSlot: null,
    finalizedSlotRange: null,
    finalizedBlockTime: null,
    passed: false,
    checks: [
      {
        id: 'rpc.observation',
        passed: false,
        expected: 'complete finalized stable-read window',
        observed: null,
        message: 'Finalized RPC observation did not complete; no deployment conclusion was made.',
      },
    ],
    observed: {
      genesisHash: null,
      program: null,
      protocolConfig: null,
      usdcMint: null,
      allowlist: [],
      artifacts: {
        localProgramBytesLength: null,
        localProgramBytesSha256: null,
        idlSha256: null,
      },
    },
  });
}

export async function verifyDeployment(input: VerifyDeploymentInput): Promise<DeploymentEvidence> {
  const expected = DeploymentExpectationSchema.parse(input.expected);
  const observedAt = input.observedAt ?? new Date().toISOString();
  let snapshot: DeploymentSnapshot;
  try {
    const discriminatorBase58 = encodeBase58(anchorDiscriminator('AllowlistEntry'));
    const addresses = deriveAddresses(expected);
    const coreAddresses = [
      addresses.program,
      addresses.programData,
      addresses.config,
      addresses.usdcMint,
    ];
    const genesisHash = await input.rpc.getGenesisHash();
    const allowlistFirst = await input.rpc.getProgramAccounts(expected.programId, {
      discriminatorBase58,
    });
    const coreFirst = await input.rpc.getMultipleAccounts(coreAddresses, {
      minContextSlot: allowlistFirst.slot,
    });
    const allowlistLast = await input.rpc.getProgramAccounts(
      expected.programId,
      { discriminatorBase58 },
      { minContextSlot: coreFirst.slot },
    );
    const coreLast = await input.rpc.getMultipleAccounts(coreAddresses, {
      minContextSlot: allowlistLast.slot,
    });
    const finalizedBlockTime = await input.rpc.getBlockTime(coreLast.slot);
    snapshot = {
      observedAt,
      genesisHash,
      allowlistFirst,
      coreFirst,
      allowlistLast,
      coreLast,
      finalizedBlockTime,
    };
  } catch {
    return failedObservationEvidence(expected, observedAt);
  }
  return evaluateDeployment(snapshot, expected, {
    ...(input.artifactBytes === undefined ? {} : { artifactBytes: input.artifactBytes }),
    ...(input.idl === undefined ? {} : { idl: input.idl }),
    ...(input.idlBytes === undefined ? {} : { idlBytes: input.idlBytes }),
  });
}

export const ALLOWLIST_DISCRIMINATOR_BASE58 = encodeBase58(anchorDiscriminator('AllowlistEntry'));
export const EXPECTED_ALLOWLIST_ACCOUNT_SIZE = ALLOWLIST_ENTRY_SIZE;
