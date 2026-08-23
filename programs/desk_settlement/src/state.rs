use anchor_lang::prelude::*;

pub const CONFIG_SEED: &[u8] = b"config";
pub const AUTHORITY_SEED: &[u8] = b"authority";
pub const ALLOWLIST_SEED: &[u8] = b"allow";
pub const MAKER_SEED: &[u8] = b"maker";
pub const CANCEL_SEED: &[u8] = b"cancel";
pub const FILL_SEED: &[u8] = b"fill";

pub const ALLOWLIST_KIND_VERIFIED_COLLECTION: u8 = 0;
pub const ALLOWLIST_KIND_MINT: u8 = 1;

pub const CAPABILITY_SETTLE_CLASSIC_SPL: u16 = 1 << 0;
pub const CAPABILITY_SETTLE_TOKEN_2022: u16 = 1 << 1;
pub const KNOWN_CAPABILITIES: u16 = CAPABILITY_SETTLE_CLASSIC_SPL | CAPABILITY_SETTLE_TOKEN_2022;

/// Fixed-width storage keeps config sizing deterministic. Only entry zero is
/// enabled in V1; Token-2022 remains visible as a future capability but is
/// rejected by the settlement handler until its extension audit exists.
pub const TOKEN_PROGRAM_SLOTS: usize = 2;

#[account]
#[derive(InitSpace)]
pub struct ProtocolConfig {
    pub admin: Pubkey,
    pub paused: bool,
    pub fee_bps: u16,
    pub usdc_mint: Pubkey,
    pub cluster_genesis_hash: [u8; 32],
    pub allowed_token_programs: [Pubkey; TOKEN_PROGRAM_SLOTS],
    pub allowed_token_program_count: u8,
    pub max_give_nfts: u16,
    pub bump: u8,
}

impl ProtocolConfig {
    pub const SPACE: usize = 8 + Self::INIT_SPACE;
}

#[account]
#[derive(InitSpace)]
pub struct AllowlistEntry {
    pub kind: u8,
    pub key: Pubkey,
    pub active: bool,
    pub capabilities: u16,
    pub added_by: Pubkey,
    pub bump: u8,
}

impl AllowlistEntry {
    pub const SPACE: usize = 8 + Self::INIT_SPACE;
}

#[account]
#[derive(InitSpace)]
pub struct MakerState {
    pub maker: Pubkey,
    pub min_nonce: u64,
    pub bump: u8,
}

impl MakerState {
    pub const SPACE: usize = 8 + Self::INIT_SPACE;
}

#[account]
#[derive(InitSpace)]
pub struct CancelReceipt {
    pub maker: Pubkey,
    pub offer_hash: [u8; 32],
    pub cancelled_at: i64,
    pub bump: u8,
}

impl CancelReceipt {
    pub const SPACE: usize = 8 + Self::INIT_SPACE;
}

#[account]
#[derive(InitSpace)]
pub struct FillReceipt {
    pub offer_hash: [u8; 32],
    pub maker: Pubkey,
    pub taker: Pubkey,
    pub get_mint: Pubkey,
    pub give_nft_count: u16,
    pub usdc_mint: Pubkey,
    pub usdc_amount: u64,
    pub filled_at: i64,
    pub bump: u8,
}

impl FillReceipt {
    pub const SPACE: usize = 8 + Self::INIT_SPACE;
}
