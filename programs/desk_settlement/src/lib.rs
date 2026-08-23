#![allow(unexpected_cfgs)]

use anchor_lang::prelude::*;

pub mod error;
pub mod events;
pub mod hash;
pub mod instructions;
pub mod state;
pub mod token;

use instructions::*;

declare_id!("7b65PDRrqdsUuuAfcyBytzRUEVWae8kegi5Fyp1qJx6j");

#[program]
pub mod desk_settlement {
    use super::*;

    pub fn initialize_config(
        ctx: Context<InitializeConfig>,
        cluster_genesis_hash: [u8; 32],
        usdc_mint: Pubkey,
        max_give_nfts: u16,
    ) -> Result<()> {
        instructions::initialize_config(ctx, cluster_genesis_hash, usdc_mint, max_give_nfts)
    }

    pub fn set_pause(ctx: Context<SetPause>, paused: bool) -> Result<()> {
        instructions::set_pause(ctx, paused)
    }

    pub fn upsert_allowlist(
        ctx: Context<UpsertAllowlist>,
        kind: u8,
        key: Pubkey,
        capabilities: u16,
        active: bool,
    ) -> Result<()> {
        instructions::upsert_allowlist(ctx, kind, key, capabilities, active)
    }

    pub fn init_maker_state(ctx: Context<InitMakerState>) -> Result<()> {
        instructions::init_maker_state(ctx)
    }

    pub fn advance_min_nonce(ctx: Context<AdvanceMinNonce>, new_min_nonce: u64) -> Result<()> {
        instructions::advance_min_nonce(ctx, new_min_nonce)
    }

    pub fn cancel_offer(ctx: Context<CancelOffer>, offer_hash: [u8; 32]) -> Result<()> {
        instructions::cancel_offer(ctx, offer_hash)
    }

    pub fn fill_offer<'info>(
        ctx: Context<'_, '_, '_, 'info, FillOffer<'info>>,
        canonical_offer: Vec<u8>,
    ) -> Result<()> {
        instructions::fill_offer(ctx, canonical_offer)
    }
}
