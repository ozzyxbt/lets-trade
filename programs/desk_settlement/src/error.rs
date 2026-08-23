use anchor_lang::prelude::*;

#[error_code]
pub enum DeskError {
    #[msg("The protocol is paused")]
    ProtocolPaused,
    #[msg("V1 protocol fees must remain zero")]
    NonZeroFee,
    #[msg("The configured maximum give-NFT count is invalid")]
    InvalidMaxGiveNfts,
    #[msg("The allowlist kind is unsupported")]
    InvalidAllowlistKind,
    #[msg("The allowlist capability mask contains unsupported bits")]
    InvalidCapabilities,
    #[msg("The allowlist key cannot be the default public key")]
    InvalidAllowlistKey,
    #[msg("The supplied PDA does not match the protocol derivation")]
    InvalidPda,
    #[msg("The PDA account has an unexpected owner or contents")]
    InvalidPdaAccount,
    #[msg("The PDA account is already initialized with different data")]
    AccountAlreadyInitialized,
    #[msg("The maker nonce floor must increase strictly")]
    MinNonceNotIncreasing,
    #[msg("The canonical offer is malformed")]
    MalformedCanonicalOffer,
    #[msg("The canonical offer domain tag is invalid")]
    InvalidCanonicalDomain,
    #[msg("The canonical offer schema version is unsupported")]
    UnsupportedCanonicalVersion,
    #[msg("A canonical presence byte is not 0 or 1")]
    InvalidPresenceFlag,
    #[msg("Canonical give NFTs are not in strict mint-byte order")]
    NonCanonicalGiveOrder,
    #[msg("The canonical offer contains a duplicate mint")]
    DuplicateMint,
    #[msg("The canonical offer has no positive give leg")]
    EmptyGive,
    #[msg("The canonical offer contains a zero USDC amount")]
    ZeroUsdcAmount,
    #[msg("The canonical offer cluster does not match protocol config")]
    WrongCluster,
    #[msg("The canonical offer program id does not match this program")]
    WrongProgram,
    #[msg("The canonical offer maker does not match the maker account")]
    WrongMaker,
    #[msg("The immediately preceding instruction is not the exact Ed25519 verification")]
    InvalidEd25519Instruction,
    #[msg("The canonical offer signature does not match the Ed25519 instruction")]
    SignatureMismatch,
    #[msg("The offer is expired")]
    OfferExpired,
    #[msg("The offer nonce is below the maker's nonce floor")]
    NonceInvalidated,
    #[msg("The offer was cancelled")]
    OfferCancelled,
    #[msg("The offer was already filled")]
    OfferAlreadyFilled,
    #[msg("The caller does not match the offer's specific taker")]
    UnauthorizedTaker,
    #[msg("The give NFT count exceeds protocol config")]
    TooManyGiveNfts,
    #[msg("The fill remaining-account layout is invalid")]
    InvalidRemainingAccounts,
    #[msg("An economic account is not writable")]
    AccountNotWritable,
    #[msg("An economic source or destination account is reused")]
    DuplicateEconomicAccount,
    #[msg("V1 settlement supports only the classic SPL Token program")]
    UnsupportedTokenProgram,
    #[msg("A token or mint account is owned by the wrong program")]
    WrongTokenAccountProgram,
    #[msg("A mint account is invalid")]
    InvalidMintAccount,
    #[msg("An NFT mint must have supply 1 and decimals 0")]
    InvalidNftMint,
    #[msg("A token account is invalid or uninitialized")]
    InvalidTokenAccount,
    #[msg("A token account has the wrong mint")]
    WrongTokenMint,
    #[msg("A source or destination token account has the wrong owner")]
    WrongTokenOwner,
    #[msg("An NFT source account must contain exactly one token")]
    WrongNftAmount,
    #[msg("An NFT destination account must be empty before settlement")]
    NftDestinationNotEmpty,
    #[msg("The settlement authority delegate is missing or incorrect")]
    MissingDelegate,
    #[msg("The delegated token amount is insufficient")]
    InsufficientDelegatedAmount,
    #[msg("The USDC mint does not match protocol config")]
    WrongUsdcMint,
    #[msg("The USDC source balance is insufficient")]
    InsufficientUsdcBalance,
    #[msg("The Metaplex metadata account is invalid")]
    InvalidMetadata,
    #[msg("The Metaplex metadata PDA does not match the NFT mint")]
    WrongMetadataPda,
    #[msg("This NFT standard is explicitly unsupported in V1")]
    UnsupportedNftStandard,
    #[msg("No active on-chain settlement allowlist entry authorizes this NFT")]
    AssetNotAllowlisted,
    #[msg("The selected allowlist account does not match the mint or verified collection")]
    WrongAllowlistEntry,
    #[msg("An arithmetic or size calculation overflowed")]
    ArithmeticOverflow,
    #[msg("An account could not be serialized safely")]
    AccountSerializationFailed,
}
