import { DeskApiClient, type OfferStatus } from '@desk/api-client';
import {
  base64ToBytes,
  bytesEqual,
  bytesToBase64,
  bytesToHex,
  decodeBase58Bytes,
  decodeCanonicalOffer,
  encodeBase58,
  encodeCanonicalOffer,
  hashCanonicalOffer,
  type CanonicalOfferInput,
} from '@desk/domain';
import {
  AllowlistKind,
  CLASSIC_TOKEN_PROGRAM_ID,
  buildAtomicFillInstructionSequence,
  buildDeterministicLegacyTransaction,
  buildDeterministicV0AtomicFillTransaction,
  buildReviewedDeskCancelOffer,
  buildReviewedDeskCreateOffer,
  buildReviewedDeskWorkflowTransaction,
  createAdvanceMinNonceInstruction,
  createIdempotentAssociatedTokenInstruction,
  createOfferSignatureEnvelope,
  deriveAssociatedTokenAddress,
  deriveMakerStatePda,
  deriveOfferCreationAtomicFillLookupAddresses,
  loadFrozenAddressLookupTableForSigning,
  planFrozenAddressLookupTableLifecycle,
  toPublicKey,
  validateSignedLegacyTransaction,
  validateSignedV0AtomicFillTransaction,
  type AllowlistSelection,
} from '@desk/solana-client';
import {
  ComputeBudgetProgram,
  Connection,
  VersionedTransaction,
  type PublicKey,
  type Transaction,
  type TransactionInstruction,
} from '@solana/web3.js';

import type {
  AcceptOfferOptions,
  AcceptOfferResult,
  AdvanceMinNonceResult,
  AssetListResponse,
  AssetPreferenceResponse,
  AssetPreferencesResponse,
  BuiltAcceptOfferBundle,
  CancelOfferOptions,
  CancelOfferResult,
  CreateOfferOptions,
  CreateOfferResult,
  DeskProtocolConfig,
  DeskSwapClientOptions,
  DeskWalletAdapter,
  InboxResponse,
  LookupTableSnapshot,
  OfferDetailResponse,
  OfferEconomicSummary,
  OfferListResponse,
  OfferVerificationResult,
  PrepareOfferParams,
  PreparedCancelBundle,
  PreparedOfferBundle,
  StandaloneOfferPayload,
} from './types.js';
import {
  DeskSdkError,
  assertConnectedWallet,
  formatUsdcBaseUnits,
  generateRandomSaltHex,
  generateUuidV4,
  parseUsdcDecimalToBaseUnits,
  resolveMarketplaceCardUrl,
  signApiIntent,
} from './wallet.js';

const DEFAULT_OFFER_TTL_SECONDS = 24 * 60 * 60;
const DEFAULT_SIGNED_INTENT_TTL_SECONDS = 300;
const DEFAULT_USDC_DECIMALS = 6;
const DEFAULT_COMPUTE_UNIT_LIMIT = 300_000;

function compareMintBytes(leftMint: string, rightMint: string): number {
  const left = toPublicKey(leftMint, 'mint').toBytes();
  const right = toPublicKey(rightMint, 'mint').toBytes();
  for (let index = 0; index < 32; index += 1) {
    const diff = left[index]! - right[index]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

function defaultAllowlistSelection(
  mint: string,
  override?: AllowlistSelection,
): AllowlistSelection {
  return override ?? { kind: AllowlistKind.Mint, key: mint };
}

function normalizeCanonicalBytes(input: Uint8Array | string): Uint8Array {
  return typeof input === 'string' ? base64ToBytes(input) : new Uint8Array(input);
}

/**
 * Verifies an Ed25519 signature over raw message bytes using WebCrypto.
 * Works natively in modern browsers and Node.js 22+.
 */
async function verifyEd25519Signature(
  publicKeyBytes: Uint8Array,
  signatureBytes: Uint8Array,
  message: Uint8Array,
): Promise<boolean> {
  if (publicKeyBytes.length !== 32 || signatureBytes.length !== 64) {
    return false;
  }
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) {
    throw new DeskSdkError(
      'CRYPTO_UNAVAILABLE',
      'WebCrypto SubtleCrypto is required to verify Ed25519 offer signatures.',
    );
  }
  const key = await subtle.importKey(
    'raw',
    publicKeyBytes as BufferSource,
    { name: 'Ed25519' },
    false,
    ['verify'],
  );
  return subtle.verify(
    { name: 'Ed25519' },
    key,
    signatureBytes as BufferSource,
    message as BufferSource,
  );
}

function parseMakerMinNonce(accountData: Uint8Array): string {
  // Anchor account layout: 8-byte discriminator + 32-byte maker pubkey + u64 little-endian min_nonce
  if (accountData.length < 48) {
    return '0';
  }
  const view = new DataView(accountData.buffer, accountData.byteOffset, accountData.byteLength);
  return view.getBigUint64(40, true).toString();
}

function extractTxSignatureBase58(tx: Transaction | VersionedTransaction): string {
  if (tx instanceof VersionedTransaction) {
    const first = tx.signatures[0];
    if (first === undefined || first.length !== 64 || first.every((byte) => byte === 0)) {
      throw new DeskSdkError('MISSING_SIGNATURE', 'Signed v0 transaction has no signature.');
    }
    return encodeBase58(first);
  }
  const first = tx.signatures[0]?.signature;
  if (first === null || first === undefined || first.length !== 64) {
    throw new DeskSdkError('MISSING_SIGNATURE', 'Signed legacy transaction has no signature.');
  }
  return encodeBase58(new Uint8Array(first));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Decodes, re-encodes (rejecting non-canonical bytes), hashes, and returns a
 * complete human- and machine-readable economic summary of a canonical V1 offer.
 */
export async function summarizeCanonicalOffer(
  canonicalBytesOrBase64: Uint8Array | string,
  usdcDecimals = DEFAULT_USDC_DECIMALS,
): Promise<OfferEconomicSummary> {
  const bytes = normalizeCanonicalBytes(canonicalBytesOrBase64);
  const canonical = decodeCanonicalOffer(bytes);
  const reencoded = encodeCanonicalOffer(canonical);
  if (!bytesEqual(bytes, reencoded)) {
    throw new DeskSdkError(
      'NON_CANONICAL_OFFER',
      'Submitted offer bytes do not match their canonical V1 encoding.',
    );
  }
  const offerHash = bytesToHex(await hashCanonicalOffer(canonical));
  const giveNfts = canonical.give
    .filter((leg) => leg.type === 'nft')
    .map((leg) => ({ mint: leg.mint, tokenProgram: leg.tokenProgram }));
  const usdcLeg = canonical.give.find((leg) => leg.type === 'spl_token');

  return {
    offerHash,
    version: 1,
    clusterGenesisHash: canonical.clusterGenesisHash,
    programId: canonical.programId,
    maker: canonical.maker,
    taker: canonical.taker,
    getMint: canonical.get[0].mint,
    getTokenProgram: canonical.get[0].tokenProgram,
    giveNfts,
    usdc:
      usdcLeg === undefined
        ? null
        : {
            mint: usdcLeg.mint,
            amountBaseUnits: usdcLeg.amountBaseUnits,
            formattedAmount: formatUsdcBaseUnits(usdcLeg.amountBaseUnits, usdcDecimals),
            decimals: usdcDecimals,
          },
    expiryUnix: canonical.expiryUnix,
    nonce: canonical.nonce,
    feeBps: 0,
    canonical,
  };
}

/**
 * Independently verifies a canonical V1 offer's byte encoding, optional domain
 * bindings (cluster genesis hash + program ID), and maker Ed25519 signature over
 * the exact 48-byte `DESK_OFFER_HASH\x01 || sha256(canonical)` envelope.
 */
export async function verifyCanonicalOffer(
  canonicalBytesOrBase64: Uint8Array | string,
  makerSignatureBase58: string,
  expectedProtocol?: Pick<DeskProtocolConfig, 'clusterGenesisHash' | 'programId' | 'usdcDecimals'>,
): Promise<OfferVerificationResult> {
  try {
    const summary = await summarizeCanonicalOffer(
      canonicalBytesOrBase64,
      expectedProtocol?.usdcDecimals ?? DEFAULT_USDC_DECIMALS,
    );
    if (expectedProtocol !== undefined) {
      if (summary.programId !== expectedProtocol.programId) {
        return { valid: false, reason: 'Offer program ID does not match the configured protocol.' };
      }
      if (summary.clusterGenesisHash !== expectedProtocol.clusterGenesisHash) {
        return {
          valid: false,
          reason: 'Offer cluster genesis hash does not match the configured cluster.',
        };
      }
    }
    const offerHashBytes = await hashCanonicalOffer(summary.canonical);
    const envelope = createOfferSignatureEnvelope(offerHashBytes);
    const makerBytes = toPublicKey(summary.maker, 'maker').toBytes();
    const sigBytes = decodeBase58Bytes(makerSignatureBase58, 64);
    const verified = await verifyEd25519Signature(makerBytes, sigBytes, envelope);
    if (!verified) {
      return { valid: false, reason: 'Maker Ed25519 signature verification failed.' };
    }
    return { valid: true, summary };
  } catch (error) {
    return {
      valid: false,
      reason: error instanceof Error ? error.message : 'Offer verification failed.',
    };
  }
}

/**
 * High-level Desk Swap integration client for TCG marketplaces.
 *
 * Supports both:
 * 1. **Contract-only mode** (`rpcUrl` + `protocol`, no backend required)
 * 2. **Full marketplace mode** (`apiUrl` + `rpcUrl`, with discovery API & inbox)
 */
export class DeskSwapClient {
  readonly #apiClient: DeskApiClient | null;
  readonly #connection: Connection | null;
  readonly #rpcUrl: string | null;
  readonly #fetch: typeof globalThis.fetch;
  readonly #marketplace: string | undefined;
  readonly #collections: readonly string[];
  readonly #cardUrlTemplate: string | undefined;
  #protocolConfig: DeskProtocolConfig | null;
  #wallet: DeskWalletAdapter | null;

  public constructor(options: DeskSwapClientOptions = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#apiClient =
      options.apiClient ??
      (options.apiUrl !== undefined
        ? new DeskApiClient({ baseUrl: options.apiUrl, fetch: this.#fetch })
        : null);
    this.#rpcUrl = options.rpcUrl ?? options.connection?.rpcEndpoint ?? null;
    this.#connection =
      options.connection ??
      (options.rpcUrl !== undefined
        ? new Connection(options.rpcUrl, options.protocol?.commitment ?? 'confirmed')
        : null);
    this.#protocolConfig = options.protocol ?? null;
    this.#wallet = options.wallet ?? null;
    this.#marketplace = options.marketplace;
    this.#collections =
      options.collections !== undefined
        ? [
            ...new Set(
              options.collections.map((address) => toPublicKey(address, 'collection').toBase58()),
            ),
          ]
        : [];
    this.#cardUrlTemplate = options.cardUrlTemplate;
  }

  public getWallet(): DeskWalletAdapter | null {
    return this.#wallet;
  }

  public setWallet(wallet: DeskWalletAdapter | null): void {
    this.#wallet = wallet;
  }

  public getMarketplace(): string | undefined {
    return this.#marketplace;
  }

  public getCollections(): readonly string[] {
    return this.#collections;
  }

  public resolveCardUrl(mint: string): string | null {
    return resolveMarketplaceCardUrl(this.#cardUrlTemplate, mint);
  }

  public hasApi(): boolean {
    return this.#apiClient !== null;
  }

  public getApiClient(): DeskApiClient {
    if (this.#apiClient === null) {
      throw new DeskSdkError(
        'API_NOT_CONFIGURED',
        'Discovery API is not configured. Pass `apiUrl` or `apiClient` to use discovery endpoints.',
      );
    }
    return this.#apiClient;
  }

  public getConnection(): Connection {
    if (this.#connection === null) {
      throw new DeskSdkError(
        'RPC_NOT_CONFIGURED',
        'Solana RPC is not configured. Pass `rpcUrl` or `connection` to perform on-chain operations.',
      );
    }
    return this.#connection;
  }

  /** Returns explicit protocol configuration or fetches and caches `GET /v1/config`. */
  public async getProtocolConfig(
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<DeskProtocolConfig> {
    if (this.#protocolConfig !== null) {
      return this.#protocolConfig;
    }
    const api = this.getApiClient();
    const remote = await api.config(options);
    this.#protocolConfig = {
      cluster: remote.cluster,
      clusterGenesisHash: remote.clusterGenesisHash,
      programId: remote.programId,
      usdcMint: remote.usdcMint,
      usdcDecimals: DEFAULT_USDC_DECIMALS,
      maxGiveNfts: remote.maxGiveNfts,
      maxOfferTtlSeconds: remote.maxOfferTtlSeconds,
      commitment: remote.commitment,
    };
    return this.#protocolConfig;
  }

  // ---------------------------------------------------------------------------
  // Read-only discovery (works without a connected wallet)
  // ---------------------------------------------------------------------------

  public listOffersForMint(
    mint: string,
    options: {
      readonly status?: OfferStatus;
      readonly cursor?: string;
      readonly limit?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<OfferListResponse> {
    return this.getApiClient().listOffers(
      {
        mint,
        ...(options.status === undefined ? {} : { status: options.status }),
        ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      },
      options.signal === undefined ? {} : { signal: options.signal },
    );
  }

  public getOffer(
    offerHash: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<OfferDetailResponse> {
    return this.getApiClient().getOffer(offerHash, options);
  }

  public getInbox(
    address?: string,
    options: {
      readonly cursor?: string;
      readonly limit?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<InboxResponse> {
    const resolvedAddress = address ?? assertConnectedWallet(this.#wallet).publicKey.toBase58();
    return this.getApiClient().listInbox(
      {
        address: resolvedAddress,
        ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      },
      options.signal === undefined ? {} : { signal: options.signal },
    );
  }

  public async listAllowlistedAssets(
    owner?: string,
    options: {
      readonly allowlisted?: boolean;
      readonly collections?: readonly string[];
      readonly cursor?: string;
      readonly limit?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<AssetListResponse> {
    const resolvedOwner = owner ?? assertConnectedWallet(this.#wallet).publicKey.toBase58();
    const effectiveCollections =
      options.collections !== undefined
        ? [
            ...new Set(
              options.collections.map((address) => toPublicKey(address, 'collection').toBase58()),
            ),
          ]
        : this.#collections;
    const response = await this.getApiClient().listAssets(
      {
        owner: resolvedOwner,
        ...(options.allowlisted === undefined
          ? { allowlisted: true }
          : { allowlisted: options.allowlisted }),
        ...(effectiveCollections.length === 0 ? {} : { collections: effectiveCollections }),
        ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      },
      options.signal === undefined ? {} : { signal: options.signal },
    );
    if (effectiveCollections.length === 0) {
      return response;
    }
    // Fail-closed client-side enforcement so only verified assets from the
    // marketplace's configured contracts are ever surfaced.
    const allowedSet = new Set(effectiveCollections);
    return {
      ...response,
      items: response.items.filter(
        (asset) =>
          asset.collectionVerified &&
          asset.collectionMint !== null &&
          allowedSet.has(asset.collectionMint),
      ),
    };
  }

  public listAssetPreferences(
    address?: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<AssetPreferencesResponse> {
    const resolvedAddress = address ?? assertConnectedWallet(this.#wallet).publicKey.toBase58();
    return this.getApiClient().listAssetPreferences(resolvedAddress, options);
  }

  // ---------------------------------------------------------------------------
  // Pure / Contract-only Offer Preparation & Verification
  // ---------------------------------------------------------------------------

  public summarizeOffer(
    canonicalBytesOrBase64: Uint8Array | string,
    usdcDecimals?: number,
  ): Promise<OfferEconomicSummary> {
    return summarizeCanonicalOffer(
      canonicalBytesOrBase64,
      usdcDecimals ?? this.#protocolConfig?.usdcDecimals ?? DEFAULT_USDC_DECIMALS,
    );
  }

  public async verifyOffer(
    canonicalBytesOrBase64: Uint8Array | string,
    makerSignatureBase58: string,
  ): Promise<OfferVerificationResult> {
    const protocol =
      this.#protocolConfig !== null
        ? this.#protocolConfig
        : this.#apiClient !== null
          ? await this.getProtocolConfig()
          : undefined;
    return verifyCanonicalOffer(canonicalBytesOrBase64, makerSignatureBase58, protocol);
  }

  /**
   * Builds canonical V1 offer bytes, deterministic SPL delegation approval
   * instructions, the 48-byte Ed25519 signing envelope, and the exact per-offer
   * Address Lookup Table address list. Works in both contract-only and API modes.
   */
  public async prepareOffer(
    params: PrepareOfferParams,
    makerAddress?: string,
  ): Promise<PreparedOfferBundle> {
    const protocol = await this.getProtocolConfig();
    const maker = makerAddress ?? assertConnectedWallet(this.#wallet).publicKey.toBase58();
    const usdcDecimals = protocol.usdcDecimals ?? DEFAULT_USDC_DECIMALS;

    if (params.giveNfts.length === 0) {
      throw new DeskSdkError(
        'GIVE_NFT_REQUIRED',
        'Offer creation requires at least one allowlisted maker NFT.',
      );
    }
    if (protocol.maxGiveNfts !== undefined && params.giveNfts.length > protocol.maxGiveNfts) {
      throw new DeskSdkError(
        'MAX_GIVE_NFTS_EXCEEDED',
        `Offer exceeds the protocol limit of ${protocol.maxGiveNfts} maker NFTs.`,
      );
    }

    const sortedGiveNfts = [...params.giveNfts].sort((left, right) =>
      compareMintBytes(left.mint, right.mint),
    );
    const giveNftSources = sortedGiveNfts.map((entry) => ({
      mint: entry.mint,
      source:
        entry.sourceTokenAccount ??
        deriveAssociatedTokenAddress({ owner: maker, mint: entry.mint }).toBase58(),
      allowlist: defaultAllowlistSelection(entry.mint, entry.allowlist),
    }));

    const usdcBaseUnits =
      params.usdcAmountBaseUnits ??
      (params.usdcAmount !== undefined && params.usdcAmount.trim().length > 0
        ? parseUsdcDecimalToBaseUnits(params.usdcAmount, usdcDecimals)
        : undefined);
    const usdcSourceAccount =
      usdcBaseUnits === undefined
        ? undefined
        : (params.usdcSourceTokenAccount ??
          deriveAssociatedTokenAddress({ owner: maker, mint: protocol.usdcMint }).toBase58());

    let makerStateExists = params.makerStateExists;
    let nonce = params.nonce;
    if ((makerStateExists === undefined || nonce === undefined) && this.#connection !== null) {
      const makerStatePda = deriveMakerStatePda(protocol.programId, maker).address;
      const accountInfo = await this.#connection.getAccountInfo(makerStatePda, 'confirmed');
      makerStateExists ??= accountInfo !== null;
      nonce ??= accountInfo !== null ? parseMakerMinNonce(accountInfo.data) : '0';
    }
    makerStateExists ??= false;
    nonce ??= '0';

    const nowUnix = BigInt(Math.floor(Date.now() / 1000));
    const ttlSeconds = params.ttlSeconds ?? DEFAULT_OFFER_TTL_SECONDS;
    if (protocol.maxOfferTtlSeconds !== undefined && ttlSeconds > protocol.maxOfferTtlSeconds) {
      throw new DeskSdkError(
        'OFFER_TTL_EXCEEDED',
        `Offer TTL (${ttlSeconds}s) exceeds protocol maximum (${protocol.maxOfferTtlSeconds}s).`,
      );
    }
    const expiryUnix = params.expiryUnix ?? (nowUnix + BigInt(ttlSeconds)).toString();

    const canonicalInput: CanonicalOfferInput = {
      version: 1,
      chain: 'solana',
      clusterGenesisHash: protocol.clusterGenesisHash,
      programId: protocol.programId,
      maker,
      taker: params.taker ?? null,
      get: [
        {
          type: 'nft',
          mint: params.targetMint,
          tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
          amount: '1',
        },
      ],
      give: [
        ...giveNftSources.map((entry) => ({
          type: 'nft' as const,
          mint: entry.mint,
          tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
          amount: '1' as const,
        })),
        ...(usdcBaseUnits === undefined
          ? []
          : [
              {
                type: 'spl_token' as const,
                mint: protocol.usdcMint,
                amountBaseUnits: usdcBaseUnits,
              },
            ]),
      ],
      expiryUnix,
      nonce,
      salt: params.saltHex ?? generateRandomSaltHex(),
    };

    const canonicalBytes = encodeCanonicalOffer(canonicalInput);
    const reviewed = await buildReviewedDeskCreateOffer({
      programId: protocol.programId,
      expectedClusterGenesisHash: protocol.clusterGenesisHash,
      canonicalOffer: canonicalBytes,
      maker,
      makerStateExists,
      giveNfts: giveNftSources.map((entry) => ({
        mint: entry.mint,
        source: entry.source,
      })),
      ...(usdcBaseUnits === undefined || usdcSourceAccount === undefined
        ? {}
        : {
            usdc: {
              mint: protocol.usdcMint,
              source: usdcSourceAccount,
              amountBaseUnits: usdcBaseUnits,
              decimals: usdcDecimals,
            },
          }),
    });

    const lookupTableKeys = await deriveOfferCreationAtomicFillLookupAddresses({
      programId: protocol.programId,
      expectedClusterGenesisHash: protocol.clusterGenesisHash,
      canonicalOffer: canonicalBytes,
      targetNftAllowlist: defaultAllowlistSelection(params.targetMint, params.targetAllowlist),
      giveNfts: giveNftSources,
      ...(usdcSourceAccount === undefined
        ? {}
        : { usdc: { mint: protocol.usdcMint, source: usdcSourceAccount } }),
    });

    const summary = await summarizeCanonicalOffer(canonicalBytes, usdcDecimals);
    return {
      reviewed,
      summary,
      canonicalBytes,
      canonicalBytesBase64: bytesToBase64(canonicalBytes),
      offerHash: summary.offerHash,
      offerSigningMessage: reviewed.offerSigningMessage,
      sourceAccounts: {
        giveNfts: giveNftSources.map((entry) => ({
          mint: entry.mint,
          tokenAccount: entry.source,
        })),
        ...(usdcSourceAccount === undefined ? {} : { usdcTokenAccount: usdcSourceAccount }),
      },
      lookupTableAddresses: lookupTableKeys.map((key) => key.toBase58()),
      buildApprovalTransaction: (recentBlockhash: string) =>
        buildReviewedDeskWorkflowTransaction(reviewed, recentBlockhash).built,
    };
  }

  /**
   * Executes the complete maker flow:
   * 1. Approves exact SPL Token delegations (and initializes MakerState if needed)
   * 2. Creates, extends, and freezes the deterministic per-offer Address Lookup Table
   * 3. Signs the exact 48-byte `DESK_OFFER_HASH` envelope with the connected wallet
   * 4. Optionally publishes the offer to the discovery API
   */
  public async createOffer(
    params: PrepareOfferParams,
    options: CreateOfferOptions = {},
  ): Promise<CreateOfferResult> {
    const wallet = assertConnectedWallet(this.#wallet);
    const connection = this.getConnection();
    const protocol = await this.getProtocolConfig();

    options.onProgress?.('preparing');
    const prepared = await this.prepareOffer(params, wallet.publicKey.toBase58());

    options.onProgress?.('approving_tokens');
    const approvalTxSignature = await this.#signSimulateAndSendLegacy({
      wallet,
      connection,
      instructions: prepared.reviewed.instructions,
      validateSigned: (serialized, blockhash) =>
        validateSignedLegacyTransaction(serialized, {
          payer: wallet.publicKey,
          recentBlockhash: blockhash,
          instructions: prepared.reviewed.instructions,
        }),
    });

    options.onProgress?.('creating_lookup_table');
    const lookupTable =
      options.lookupTable ??
      (await this.#createAndFreezeOfferLookupTable(
        wallet,
        connection,
        prepared.lookupTableAddresses,
      ));

    options.onProgress?.('signing_offer');
    const signatureBytes = await wallet.signMessage(prepared.offerSigningMessage);
    if (!(signatureBytes instanceof Uint8Array) || signatureBytes.length !== 64) {
      throw new DeskSdkError(
        'INVALID_SIGNATURE',
        'Wallet returned an invalid Ed25519 signature for the offer envelope.',
      );
    }
    const makerSignatureBase58 = encodeBase58(signatureBytes);
    const verification = await verifyCanonicalOffer(
      prepared.canonicalBytes,
      makerSignatureBase58,
      protocol,
    );
    if (!verification.valid) {
      throw new DeskSdkError(
        'SIGNATURE_VERIFICATION_FAILED',
        `Locally verifying the wallet offer signature failed: ${verification.reason}`,
      );
    }

    let published: CreateOfferResult['published'] = null;
    if (this.#apiClient !== null && options.publish !== false) {
      options.onProgress?.('publishing');
      const presentation =
        params.note !== undefined || this.#marketplace !== undefined || params.pageUrl !== undefined
          ? {
              ...(params.note !== undefined && params.note.length > 0 ? { note: params.note } : {}),
              ...(this.#marketplace !== undefined ? { marketplace: this.#marketplace } : {}),
              ...(params.pageUrl !== undefined ? { pageUrl: params.pageUrl } : {}),
            }
          : undefined;
      published = await this.#apiClient.createOffer({
        canonicalBytesBase64: prepared.canonicalBytesBase64,
        makerSignatureBase58,
        sourceAccounts: {
          giveNfts: [...prepared.sourceAccounts.giveNfts],
          ...(prepared.sourceAccounts.usdcTokenAccount === undefined
            ? {}
            : { usdcTokenAccount: prepared.sourceAccounts.usdcTokenAccount }),
        },
        lookupTable: {
          address: lookupTable.address,
          addresses: [...lookupTable.addresses],
        },
        ...(presentation !== undefined && Object.keys(presentation).length > 0
          ? { presentation }
          : {}),
        idempotencyKey: options.idempotencyKey ?? generateUuidV4(),
      });
    }

    options.onProgress?.('done');
    return {
      offerHash: prepared.offerHash,
      canonicalBytesBase64: prepared.canonicalBytesBase64,
      makerSignatureBase58,
      approvalTxSignature,
      lookupTable,
      summary: prepared.summary,
      published,
    };
  }

  /**
   * Builds and self-validates the deterministic v0 atomic fill transaction for an
   * offer (fetched by hash from API, or passed directly in contract-only mode).
   */
  public async buildAcceptOfferTransaction(
    offerOrHash: string | StandaloneOfferPayload,
    takerAddress?: string,
    options: AcceptOfferOptions = {},
  ): Promise<BuiltAcceptOfferBundle> {
    const protocol = await this.getProtocolConfig();
    const connection = this.getConnection();
    const taker = takerAddress ?? assertConnectedWallet(this.#wallet).publicKey.toBase58();

    const payload = await this.#resolveOfferPayload(offerOrHash);
    const verification = await verifyCanonicalOffer(
      payload.canonicalBytesBase64,
      payload.makerSignatureBase58,
      protocol,
    );
    if (!verification.valid) {
      throw new DeskSdkError('INVALID_OFFER', verification.reason);
    }
    const { summary } = verification;
    if (summary.taker !== null && summary.taker !== taker) {
      throw new DeskSdkError(
        'UNAUTHORIZED_TAKER',
        'This offer is addressed to a different taker wallet.',
      );
    }

    const rpcUrl = this.#rpcUrl ?? connection.rpcEndpoint;
    const reviewedLookupTable = await loadFrozenAddressLookupTableForSigning({
      rpcUrl,
      snapshot: payload.lookupTable,
      fetch: this.#fetch,
    });

    const canonicalBytes = base64ToBytes(payload.canonicalBytesBase64);
    const makerSignature = decodeBase58Bytes(payload.makerSignatureBase58, 64);

    const getSource =
      options.takerTargetTokenAccount ??
      deriveAssociatedTokenAddress({ owner: taker, mint: summary.getMint }).toBase58();
    const getDestination = deriveAssociatedTokenAddress({
      owner: summary.maker,
      mint: summary.getMint,
    });

    const giveSourceByMint = new Map(
      payload.sourceAccounts.giveNfts.map((entry) => [entry.mint, entry.tokenAccount]),
    );
    const giveAccounts = summary.giveNfts.map((leg) => {
      const source = giveSourceByMint.get(leg.mint);
      if (source === undefined) {
        throw new DeskSdkError(
          'MISSING_SOURCE_ACCOUNT',
          `Missing maker source token account for give NFT ${leg.mint}.`,
        );
      }
      return {
        source,
        destination: deriveAssociatedTokenAddress({ owner: taker, mint: leg.mint }),
        mint: leg.mint,
        allowlist: defaultAllowlistSelection(leg.mint, options.giveAllowlists?.[leg.mint]),
      };
    });

    const usdcAccounts =
      summary.usdc === null
        ? undefined
        : (() => {
            const source = payload.sourceAccounts.usdcTokenAccount;
            if (source === undefined) {
              throw new DeskSdkError(
                'MISSING_SOURCE_ACCOUNT',
                'Missing maker USDC source token account for offer.',
              );
            }
            return {
              source,
              destination: deriveAssociatedTokenAddress({ owner: taker, mint: summary.usdc.mint }),
              mint: summary.usdc.mint,
            };
          })();

    const computeBudgetInstructions: TransactionInstruction[] = [
      ComputeBudgetProgram.setComputeUnitLimit({
        units: options.computeUnitLimit ?? DEFAULT_COMPUTE_UNIT_LIMIT,
      }),
      ...(options.computeUnitPriceMicroLamports !== undefined
        ? [
            ComputeBudgetProgram.setComputeUnitPrice({
              microLamports: options.computeUnitPriceMicroLamports,
            }),
          ]
        : []),
    ];

    const ataInstructions: TransactionInstruction[] = [
      createIdempotentAssociatedTokenInstruction({
        payer: taker,
        owner: summary.maker,
        mint: summary.getMint,
      }),
      ...giveAccounts.map((leg) =>
        createIdempotentAssociatedTokenInstruction({
          payer: taker,
          owner: taker,
          mint: leg.mint,
        }),
      ),
      ...(usdcAccounts === undefined
        ? []
        : [
            createIdempotentAssociatedTokenInstruction({
              payer: taker,
              owner: taker,
              mint: usdcAccounts.mint,
            }),
          ]),
    ];

    const instructions = await buildAtomicFillInstructionSequence({
      programId: protocol.programId,
      expectedClusterGenesisHash: protocol.clusterGenesisHash,
      canonicalOffer: canonicalBytes,
      makerSignature,
      computeBudgetInstructions,
      ataInstructions,
      accounts: {
        taker,
        getNft: {
          source: getSource,
          destination: getDestination,
          mint: summary.getMint,
          allowlist: defaultAllowlistSelection(summary.getMint, options.targetAllowlist),
        },
        giveNfts: giveAccounts,
        ...(usdcAccounts === undefined ? {} : { usdc: usdcAccounts }),
      },
    });

    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
    const built = await buildDeterministicV0AtomicFillTransaction({
      payer: taker,
      recentBlockhash: blockhash,
      instructions,
      lookupTable: reviewedLookupTable,
      programId: protocol.programId,
      canonicalOffer: canonicalBytes,
      makerSignature,
    });

    return {
      offerHash: summary.offerHash,
      summary,
      built,
      instructions,
      lookupTable: reviewedLookupTable,
      recentBlockhash: blockhash,
      lastValidBlockHeight,
    };
  }

  /**
   * Executes the full atomic acceptance flow for an offer:
   * fetches/verifies -> builds deterministic v0/ALT tx -> simulates -> wallet signs
   * -> validates exact signed intent -> submits & confirms -> records observation.
   */
  public async acceptOffer(
    offerOrHash: string | StandaloneOfferPayload,
    options: AcceptOfferOptions = {},
  ): Promise<AcceptOfferResult> {
    const wallet = assertConnectedWallet(this.#wallet);
    const connection = this.getConnection();
    const protocol = await this.getProtocolConfig();

    options.onProgress?.('fetching_offer');
    const payload = await this.#resolveOfferPayload(offerOrHash);

    options.onProgress?.('verifying_offer');
    options.onProgress?.('building_transaction');
    const bundle = await this.buildAcceptOfferTransaction(
      payload,
      wallet.publicKey.toBase58(),
      options,
    );

    options.onProgress?.('simulating');
    const simulation = await connection.simulateTransaction(bundle.built.transaction, {
      commitment: 'confirmed',
      sigVerify: false,
    });
    if (simulation.value.err !== null) {
      throw new DeskSdkError(
        'SIMULATION_FAILED',
        `Atomic fill simulation failed: ${JSON.stringify(simulation.value.err)}`,
      );
    }

    options.onProgress?.('signing');
    const signed = await wallet.signTransaction(bundle.built.transaction);
    const serializedSigned = signed.serialize();

    await validateSignedV0AtomicFillTransaction(
      serializedSigned,
      {
        payer: wallet.publicKey,
        recentBlockhash: bundle.recentBlockhash,
        instructions: bundle.instructions,
        programId: protocol.programId,
        canonicalOffer: base64ToBytes(payload.canonicalBytesBase64),
        makerSignature: decodeBase58Bytes(payload.makerSignatureBase58, 64),
      },
      bundle.lookupTable,
    );

    options.onProgress?.('confirming');
    const txSignature = await connection.sendRawTransaction(serializedSigned, {
      skipPreflight: false,
      preflightCommitment: 'confirmed',
    });
    await connection.confirmTransaction(
      {
        signature: txSignature,
        blockhash: bundle.recentBlockhash,
        lastValidBlockHeight: bundle.lastValidBlockHeight,
      },
      'confirmed',
    );

    let observation: AcceptOfferResult['observation'] = null;
    if (this.#apiClient !== null && options.recordObservation !== false) {
      options.onProgress?.('recording_observation');
      const nowUnix = Math.floor(Date.now() / 1000);
      const signedIntent = await signApiIntent(wallet, {
        intentVersion: 1,
        action: 'offer_attempt',
        chain: 'solana',
        clusterGenesisHash: protocol.clusterGenesisHash,
        programId: protocol.programId,
        signer: wallet.publicKey.toBase58(),
        offerHash: bundle.offerHash,
        txSignature,
        outcome: 'submitted',
        errorCode: null,
        issuedAtUnix: String(nowUnix),
        expiresAtUnix: String(nowUnix + DEFAULT_SIGNED_INTENT_TTL_SECONDS),
        nonce: generateUuidV4(),
      });
      observation = await this.#apiClient.recordOfferAttempt(bundle.offerHash, signedIntent);
    }

    options.onProgress?.('done');
    return {
      offerHash: bundle.offerHash,
      txSignature,
      summary: bundle.summary,
      observation,
    };
  }

  /** Prepares an exact on-chain `cancel_offer` + optional delegate-revoke bundle. */
  public async prepareCancelOffer(
    canonicalBytesOrBase64: Uint8Array | string,
    makerAddress?: string,
    options: Pick<CancelOfferOptions, 'revokeSources'> = {},
  ): Promise<PreparedCancelBundle> {
    const protocol = await this.getProtocolConfig();
    const maker = makerAddress ?? assertConnectedWallet(this.#wallet).publicKey.toBase58();
    const canonicalOffer = normalizeCanonicalBytes(canonicalBytesOrBase64);
    const reviewed = await buildReviewedDeskCancelOffer({
      programId: protocol.programId,
      expectedClusterGenesisHash: protocol.clusterGenesisHash,
      canonicalOffer,
      maker,
      ...(options.revokeSources === undefined ? {} : { revokeSources: options.revokeSources }),
    });
    return {
      reviewed,
      offerHash: bytesToHex(reviewed.offerHash),
      buildTransaction: (recentBlockhash: string) =>
        buildReviewedDeskWorkflowTransaction(reviewed, recentBlockhash).built,
    };
  }

  /** Cancels an offer on-chain via deterministic `CancelReceipt` and optionally records observation. */
  public async cancelOffer(
    offerOrHash: string | Pick<StandaloneOfferPayload, 'canonicalBytesBase64'>,
    options: CancelOfferOptions = {},
  ): Promise<CancelOfferResult> {
    const wallet = assertConnectedWallet(this.#wallet);
    const connection = this.getConnection();
    const protocol = await this.getProtocolConfig();

    options.onProgress?.('building_transaction');
    const canonicalBase64 =
      typeof offerOrHash === 'string'
        ? (await this.getOffer(offerOrHash)).canonicalBytesBase64
        : offerOrHash.canonicalBytesBase64;
    const prepared = await this.prepareCancelOffer(
      canonicalBase64,
      wallet.publicKey.toBase58(),
      options,
    );

    options.onProgress?.('simulating');
    const txSignature = await this.#signSimulateAndSendLegacy({
      wallet,
      connection,
      instructions: prepared.reviewed.instructions,
      validateSigned: (serialized, blockhash) =>
        validateSignedLegacyTransaction(serialized, {
          payer: wallet.publicKey,
          recentBlockhash: blockhash,
          instructions: prepared.reviewed.instructions,
        }),
      onSigning: () => options.onProgress?.('signing'),
      onConfirming: () => options.onProgress?.('confirming'),
    });

    let observation: CancelOfferResult['observation'] = null;
    if (this.#apiClient !== null && options.recordObservation !== false) {
      options.onProgress?.('recording_observation');
      const nowUnix = Math.floor(Date.now() / 1000);
      const signedIntent = await signApiIntent(wallet, {
        intentVersion: 1,
        action: 'cancel_observation',
        chain: 'solana',
        clusterGenesisHash: protocol.clusterGenesisHash,
        programId: protocol.programId,
        signer: wallet.publicKey.toBase58(),
        offerHash: prepared.offerHash,
        txSignature,
        issuedAtUnix: String(nowUnix),
        expiresAtUnix: String(nowUnix + DEFAULT_SIGNED_INTENT_TTL_SECONDS),
        nonce: generateUuidV4(),
      });
      observation = await this.#apiClient.recordCancelObservation(prepared.offerHash, signedIntent);
    }

    options.onProgress?.('done');
    return { offerHash: prepared.offerHash, txSignature, observation };
  }

  /** Bulk-invalidates every maker offer with `nonce < newMinNonce` on-chain. */
  public async advanceMinNonce(newMinNonce: bigint | string): Promise<AdvanceMinNonceResult> {
    const wallet = assertConnectedWallet(this.#wallet);
    const connection = this.getConnection();
    const protocol = await this.getProtocolConfig();
    const instruction = createAdvanceMinNonceInstruction({
      programId: protocol.programId,
      maker: wallet.publicKey,
      newMinNonce,
    });
    const txSignature = await this.#signSimulateAndSendLegacy({
      wallet,
      connection,
      instructions: [instruction],
      validateSigned: (serialized, blockhash) =>
        validateSignedLegacyTransaction(serialized, {
          payer: wallet.publicKey,
          recentBlockhash: blockhash,
          instructions: [instruction],
        }),
    });
    return { newMinNonce: newMinNonce.toString(), txSignature };
  }

  /** Updates whether an owned card is accepting swap offers on the discovery API. */
  public async setAssetAcceptingOffers(
    mint: string,
    acceptingOffers: boolean,
  ): Promise<AssetPreferenceResponse> {
    const wallet = assertConnectedWallet(this.#wallet);
    const protocol = await this.getProtocolConfig();
    const nowUnix = Math.floor(Date.now() / 1000);
    const signedIntent = await signApiIntent(wallet, {
      intentVersion: 1,
      action: 'asset_preference',
      chain: 'solana',
      clusterGenesisHash: protocol.clusterGenesisHash,
      programId: protocol.programId,
      signer: wallet.publicKey.toBase58(),
      mint,
      acceptingOffers,
      issuedAtUnix: String(nowUnix),
      expiresAtUnix: String(nowUnix + DEFAULT_SIGNED_INTENT_TTL_SECONDS),
      nonce: generateUuidV4(),
    });
    return this.getApiClient().setAssetPreference(mint, signedIntent);
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  async #resolveOfferPayload(
    offerOrHash: string | StandaloneOfferPayload,
  ): Promise<StandaloneOfferPayload> {
    if (typeof offerOrHash !== 'string') {
      return offerOrHash;
    }
    const detail = await this.getOffer(offerOrHash);
    if (detail.lookupTable === null) {
      throw new DeskSdkError(
        'MISSING_LOOKUP_TABLE',
        'Offer detail does not contain a frozen Address Lookup Table snapshot.',
      );
    }
    return {
      canonicalBytesBase64: detail.canonicalBytesBase64,
      makerSignatureBase58: detail.makerSignatureBase58,
      sourceAccounts: {
        giveNfts: detail.sourceAccounts.giveNfts,
        ...(detail.sourceAccounts.usdcTokenAccount === undefined
          ? {}
          : { usdcTokenAccount: detail.sourceAccounts.usdcTokenAccount }),
      },
      lookupTable: detail.lookupTable,
    };
  }

  async #signSimulateAndSendLegacy(input: {
    readonly wallet: DeskWalletAdapter & { readonly publicKey: PublicKey };
    readonly connection: Connection;
    readonly instructions: readonly TransactionInstruction[];
    readonly validateSigned: (serialized: Uint8Array, recentBlockhash: string) => void;
    readonly onSigning?: () => void;
    readonly onConfirming?: () => void;
  }): Promise<string> {
    const { blockhash, lastValidBlockHeight } =
      await input.connection.getLatestBlockhash('confirmed');
    const built = buildDeterministicLegacyTransaction({
      payer: input.wallet.publicKey,
      recentBlockhash: blockhash,
      instructions: input.instructions,
    });
    const simulation = await input.connection.simulateTransaction(built.transaction);
    if (simulation.value.err !== null) {
      throw new DeskSdkError(
        'SIMULATION_FAILED',
        `Transaction simulation failed: ${JSON.stringify(simulation.value.err)}`,
      );
    }
    input.onSigning?.();
    const signed = await input.wallet.signTransaction(built.transaction);
    const serializedSigned = new Uint8Array(signed.serialize());
    input.validateSigned(serializedSigned, blockhash);

    input.onConfirming?.();
    const txSignature = await input.connection.sendRawTransaction(serializedSigned, {
      skipPreflight: false,
      preflightCommitment: 'confirmed',
    });
    await input.connection.confirmTransaction(
      { signature: txSignature, blockhash, lastValidBlockHeight },
      'confirmed',
    );
    return txSignature || extractTxSignatureBase58(signed);
  }

  async #createAndFreezeOfferLookupTable(
    wallet: DeskWalletAdapter & { readonly publicKey: PublicKey },
    connection: Connection,
    addresses: readonly string[],
  ): Promise<LookupTableSnapshot> {
    const recentSlot = await connection.getSlot('finalized');
    const plan = planFrozenAddressLookupTableLifecycle({
      authority: wallet.publicKey,
      payer: wallet.publicKey,
      recentSlot,
      makerKnownAddresses: addresses,
    });

    for (const step of plan.steps) {
      await this.#signSimulateAndSendLegacy({
        wallet,
        connection,
        instructions: step.instructions,
        validateSigned: (serialized, blockhash) =>
          validateSignedLegacyTransaction(serialized, {
            payer: wallet.publicKey,
            recentBlockhash: blockhash,
            instructions: step.instructions,
          }),
      });
      if (step.kind === 'extend') {
        // Wait at least one slot before freezing so extensions settle cleanly.
        await sleep(500);
      }
    }

    return {
      address: plan.tableAddress.toBase58(),
      addresses: plan.addresses.map((address) => address.toBase58()),
    };
  }
}

export function createDeskSwapClient(options: DeskSwapClientOptions = {}): DeskSwapClient {
  return new DeskSwapClient(options);
}
