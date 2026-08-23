use anchor_lang::prelude::*;

#[event]
pub struct ProtocolInitialized {
    pub admin: Pubkey,
    pub cluster_genesis_hash: [u8; 32],
    pub usdc_mint: Pubkey,
    pub max_give_nfts: u16,
    pub fee_bps: u16,
}

#[event]
pub struct ProtocolPauseChanged {
    pub admin: Pubkey,
    pub paused: bool,
}

#[event]
pub struct AllowlistEntryUpdated {
    pub kind: u8,
    pub key: Pubkey,
    pub capabilities: u16,
    pub active: bool,
    pub admin: Pubkey,
}

#[event]
pub struct MakerStateInitialized {
    pub maker: Pubkey,
}

#[event]
pub struct MakerMinNonceAdvanced {
    pub maker: Pubkey,
    pub previous_min_nonce: u64,
    pub new_min_nonce: u64,
}

#[event]
pub struct OfferCancelledV1 {
    pub offer_hash: [u8; 32],
    pub maker: Pubkey,
    pub cancelled_at: i64,
}

#[event]
pub struct OfferSettledV1 {
    pub offer_hash: [u8; 32],
    pub maker: Pubkey,
    pub taker: Pubkey,
    pub get_mint: Pubkey,
    pub give_mints: Vec<Pubkey>,
    pub usdc_mint: Pubkey,
    pub usdc_amount: u64,
    pub fee_bps: u16,
    pub filled_at: i64,
}
