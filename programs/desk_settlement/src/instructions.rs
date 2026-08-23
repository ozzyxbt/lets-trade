use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    program::invoke_signed, system_instruction, sysvar::instructions as instructions_sysvar,
};
use anchor_spl::token::{spl_token, Token};

use crate::{
    error::DeskError,
    events::{
        AllowlistEntryUpdated, MakerMinNonceAdvanced, MakerStateInitialized, OfferCancelledV1,
        OfferSettledV1, ProtocolInitialized, ProtocolPauseChanged,
    },
    hash::{canonical_offer_hash, parse_canonical_offer, verify_preceding_ed25519},
    state::{
        AllowlistEntry, CancelReceipt, FillReceipt, MakerState, ProtocolConfig,
        ALLOWLIST_KIND_MINT, ALLOWLIST_KIND_VERIFIED_COLLECTION, ALLOWLIST_SEED, AUTHORITY_SEED,
        CANCEL_SEED, CONFIG_SEED, FILL_SEED, KNOWN_CAPABILITIES, MAKER_SEED, TOKEN_PROGRAM_SLOTS,
    },
    token::{
        transfer_delegated, transfer_owner_nft, validate_nft_bundle, validate_usdc_bundle,
        NFT_ACCOUNT_GROUP_LEN, USDC_ACCOUNT_GROUP_LEN,
    },
};

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(
        init,
        payer = admin,
        space = ProtocolConfig::SPACE,
        seeds = [CONFIG_SEED],
        bump
    )]
    pub config: Account<'info, ProtocolConfig>,
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        constraint = program.programdata_address()? == Some(program_data.key())
    )]
    pub program: Program<'info, crate::program::DeskSettlement>,
    #[account(
        constraint = program_data.upgrade_authority_address == Some(admin.key())
    )]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

pub fn initialize_config(
    ctx: Context<InitializeConfig>,
    cluster_genesis_hash: [u8; 32],
    usdc_mint: Pubkey,
    max_give_nfts: u16,
) -> Result<()> {
    require!(max_give_nfts > 0, DeskError::InvalidMaxGiveNfts);
    require_keys_neq!(usdc_mint, Pubkey::default(), DeskError::WrongUsdcMint);

    let config = &mut ctx.accounts.config;
    config.admin = ctx.accounts.admin.key();
    config.paused = false;
    config.fee_bps = 0;
    config.usdc_mint = usdc_mint;
    config.cluster_genesis_hash = cluster_genesis_hash;
    config.allowed_token_programs = [spl_token::ID, Pubkey::default()];
    config.allowed_token_program_count = 1;
    config.max_give_nfts = max_give_nfts;
    config.bump = ctx.bumps.config;

    emit!(ProtocolInitialized {
        admin: config.admin,
        cluster_genesis_hash,
        usdc_mint,
        max_give_nfts,
        fee_bps: 0,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct SetPause<'info> {
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin
    )]
    pub config: Account<'info, ProtocolConfig>,
    pub admin: Signer<'info>,
}

pub fn set_pause(ctx: Context<SetPause>, paused: bool) -> Result<()> {
    ctx.accounts.config.paused = paused;
    emit!(ProtocolPauseChanged {
        admin: ctx.accounts.admin.key(),
        paused,
    });
    Ok(())
}

#[derive(Accounts)]
#[instruction(kind: u8, key: Pubkey)]
pub struct UpsertAllowlist<'info> {
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin
    )]
    pub config: Account<'info, ProtocolConfig>,
    #[account(mut)]
    pub admin: Signer<'info>,
    /// CHECK: Exact PDA, owner, discriminator and contents are checked before
    /// create or update so this can implement true upsert without init_if_needed.
    #[account(
        mut,
        seeds = [ALLOWLIST_SEED, &[kind], key.as_ref()],
        bump
    )]
    pub allowlist_entry: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub fn upsert_allowlist(
    ctx: Context<UpsertAllowlist>,
    kind: u8,
    key: Pubkey,
    capabilities: u16,
    active: bool,
) -> Result<()> {
    require!(
        kind == ALLOWLIST_KIND_VERIFIED_COLLECTION || kind == ALLOWLIST_KIND_MINT,
        DeskError::InvalidAllowlistKind
    );
    require_keys_neq!(key, Pubkey::default(), DeskError::InvalidAllowlistKey);
    require!(
        capabilities & !KNOWN_CAPABILITIES == 0,
        DeskError::InvalidCapabilities
    );

    let account = ctx.accounts.allowlist_entry.to_account_info();
    let bump = ctx.bumps.allowlist_entry;
    if account.owner == &crate::ID {
        let existing: AllowlistEntry = deserialize_program_account(&account)?;
        require!(
            existing.kind == kind && existing.key == key && existing.bump == bump,
            DeskError::InvalidPdaAccount
        );
    } else {
        let bump_seed = [bump];
        let seeds: &[&[u8]] = &[ALLOWLIST_SEED, &[kind], key.as_ref(), &bump_seed];
        create_or_claim_pda(
            &ctx.accounts.admin.to_account_info(),
            &account,
            &ctx.accounts.system_program.to_account_info(),
            AllowlistEntry::SPACE,
            seeds,
        )?;
    }

    let entry = AllowlistEntry {
        kind,
        key,
        active,
        capabilities,
        added_by: ctx.accounts.admin.key(),
        bump,
    };
    serialize_program_account(&account, &entry)?;
    emit!(AllowlistEntryUpdated {
        kind,
        key,
        capabilities,
        active,
        admin: ctx.accounts.admin.key(),
    });
    Ok(())
}

#[derive(Accounts)]
pub struct InitMakerState<'info> {
    #[account(
        init,
        payer = maker,
        space = MakerState::SPACE,
        seeds = [MAKER_SEED, maker.key().as_ref()],
        bump
    )]
    pub maker_state: Account<'info, MakerState>,
    #[account(mut)]
    pub maker: Signer<'info>,
    pub system_program: Program<'info, System>,
}

pub fn init_maker_state(ctx: Context<InitMakerState>) -> Result<()> {
    let state = &mut ctx.accounts.maker_state;
    state.maker = ctx.accounts.maker.key();
    state.min_nonce = 0;
    state.bump = ctx.bumps.maker_state;
    emit!(MakerStateInitialized { maker: state.maker });
    Ok(())
}

#[derive(Accounts)]
pub struct AdvanceMinNonce<'info> {
    #[account(
        mut,
        seeds = [MAKER_SEED, maker.key().as_ref()],
        bump = maker_state.bump,
        has_one = maker
    )]
    pub maker_state: Account<'info, MakerState>,
    pub maker: Signer<'info>,
}

pub fn advance_min_nonce(ctx: Context<AdvanceMinNonce>, new_min_nonce: u64) -> Result<()> {
    let state = &mut ctx.accounts.maker_state;
    require!(
        new_min_nonce > state.min_nonce,
        DeskError::MinNonceNotIncreasing
    );
    let previous_min_nonce = state.min_nonce;
    state.min_nonce = new_min_nonce;
    emit!(MakerMinNonceAdvanced {
        maker: state.maker,
        previous_min_nonce,
        new_min_nonce,
    });
    Ok(())
}

#[derive(Accounts)]
#[instruction(offer_hash: [u8; 32])]
pub struct CancelOffer<'info> {
    #[account(mut)]
    pub maker: Signer<'info>,
    /// CHECK: Exact cancel PDA and serialized receipt are checked in handler.
    #[account(
        mut,
        seeds = [CANCEL_SEED, maker.key().as_ref(), offer_hash.as_ref()],
        bump
    )]
    pub cancel_receipt: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub fn cancel_offer(ctx: Context<CancelOffer>, offer_hash: [u8; 32]) -> Result<()> {
    let receipt_account = ctx.accounts.cancel_receipt.to_account_info();
    let bump = ctx.bumps.cancel_receipt;

    if receipt_account.owner == &crate::ID {
        let existing: CancelReceipt = deserialize_program_account(&receipt_account)?;
        require!(
            existing.maker == ctx.accounts.maker.key()
                && existing.offer_hash == offer_hash
                && existing.bump == bump,
            DeskError::AccountAlreadyInitialized
        );
        // Repeating the same cancellation is deliberately idempotent.
        emit!(OfferCancelledV1 {
            offer_hash,
            maker: existing.maker,
            cancelled_at: existing.cancelled_at,
        });
        return Ok(());
    }

    let bump_seed = [bump];
    let seeds: &[&[u8]] = &[
        CANCEL_SEED,
        ctx.accounts.maker.key.as_ref(),
        offer_hash.as_ref(),
        &bump_seed,
    ];
    create_or_claim_pda(
        &ctx.accounts.maker.to_account_info(),
        &receipt_account,
        &ctx.accounts.system_program.to_account_info(),
        CancelReceipt::SPACE,
        seeds,
    )?;

    let cancelled_at = Clock::get()?.unix_timestamp;
    let receipt = CancelReceipt {
        maker: ctx.accounts.maker.key(),
        offer_hash,
        cancelled_at,
        bump,
    };
    serialize_program_account(&receipt_account, &receipt)?;
    emit!(OfferCancelledV1 {
        offer_hash,
        maker: receipt.maker,
        cancelled_at,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct FillOffer<'info> {
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump
    )]
    pub config: Account<'info, ProtocolConfig>,
    #[account(mut)]
    pub taker: Signer<'info>,
    /// CHECK: Bound to canonical bytes and MakerState by handler/constraints.
    pub maker: UncheckedAccount<'info>,
    #[account(
        seeds = [MAKER_SEED, maker.key().as_ref()],
        bump = maker_state.bump,
        has_one = maker
    )]
    pub maker_state: Account<'info, MakerState>,
    /// CHECK: PDA signer only; it deliberately has no data account.
    #[account(seeds = [AUTHORITY_SEED], bump)]
    pub settlement_authority: UncheckedAccount<'info>,
    /// CHECK: Exact hash-derived PDA, absence, owner and serialized receipt are
    /// checked by the handler. It is created only after all transfers succeed.
    #[account(mut)]
    pub fill_receipt: UncheckedAccount<'info>,
    /// CHECK: Exact hash-derived cancellation PDA and receipt are checked by handler.
    pub cancel_receipt: UncheckedAccount<'info>,
    /// CHECK: Address constraint plus Solana's checked sysvar loaders.
    #[account(address = instructions_sysvar::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,
    pub clock: Sysvar<'info, Clock>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn fill_offer<'info>(
    ctx: Context<'_, '_, '_, 'info, FillOffer<'info>>,
    canonical_bytes: Vec<u8>,
) -> Result<()> {
    let config = &ctx.accounts.config;
    require!(!config.paused, DeskError::ProtocolPaused);
    require!(config.fee_bps == 0, DeskError::NonZeroFee);
    let allowed_count = usize::from(config.allowed_token_program_count);
    require!(
        allowed_count <= TOKEN_PROGRAM_SLOTS
            && config.allowed_token_programs[..allowed_count].contains(&spl_token::ID),
        DeskError::UnsupportedTokenProgram
    );

    let offer = parse_canonical_offer(&canonical_bytes)?;
    require!(
        offer.cluster_genesis_hash == config.cluster_genesis_hash,
        DeskError::WrongCluster
    );
    require_keys_eq!(offer.program_id, crate::ID, DeskError::WrongProgram);
    require_keys_eq!(offer.maker, ctx.accounts.maker.key(), DeskError::WrongMaker);
    require!(
        offer.give_nfts.len() <= usize::from(config.max_give_nfts),
        DeskError::TooManyGiveNfts
    );

    let offer_hash = canonical_offer_hash(&canonical_bytes);
    verify_preceding_ed25519(
        &ctx.accounts.instructions_sysvar.to_account_info(),
        &offer.maker,
        &offer_hash,
    )?;
    require_unexpired(ctx.accounts.clock.unix_timestamp, offer.expiry_unix)?;
    require!(
        offer.nonce >= ctx.accounts.maker_state.min_nonce,
        DeskError::NonceInvalidated
    );

    let (expected_fill_receipt, fill_bump) =
        Pubkey::find_program_address(&[FILL_SEED, offer_hash.as_ref()], &crate::ID);
    require_keys_eq!(
        expected_fill_receipt,
        ctx.accounts.fill_receipt.key(),
        DeskError::InvalidPda
    );
    require_receipt_absent(
        &ctx.accounts.fill_receipt.to_account_info(),
        DeskError::OfferAlreadyFilled,
    )?;

    let (expected_cancel_receipt, cancel_bump) = Pubkey::find_program_address(
        &[CANCEL_SEED, offer.maker.as_ref(), offer_hash.as_ref()],
        &crate::ID,
    );
    require_keys_eq!(
        expected_cancel_receipt,
        ctx.accounts.cancel_receipt.key(),
        DeskError::InvalidPda
    );
    require_not_cancelled(
        &ctx.accounts.cancel_receipt.to_account_info(),
        &offer.maker,
        &offer_hash,
        cancel_bump,
    )?;

    if let Some(specific_taker) = offer.taker {
        require_keys_eq!(
            specific_taker,
            ctx.accounts.taker.key(),
            DeskError::UnauthorizedTaker
        );
    }

    let nft_count = offer
        .give_nfts
        .len()
        .checked_add(1)
        .ok_or_else(|| error!(DeskError::ArithmeticOverflow))?;
    let nft_accounts_len = nft_count
        .checked_mul(NFT_ACCOUNT_GROUP_LEN)
        .ok_or_else(|| error!(DeskError::ArithmeticOverflow))?;
    let expected_remaining = nft_accounts_len
        .checked_add(if offer.usdc.is_some() {
            USDC_ACCOUNT_GROUP_LEN
        } else {
            0
        })
        .ok_or_else(|| error!(DeskError::ArithmeticOverflow))?;
    require!(
        ctx.remaining_accounts.len() == expected_remaining,
        DeskError::InvalidRemainingAccounts
    );

    let mut economic_accounts = Vec::with_capacity(
        nft_count
            .checked_mul(2)
            .and_then(|value| value.checked_add(if offer.usdc.is_some() { 2 } else { 0 }))
            .ok_or_else(|| error!(DeskError::ArithmeticOverflow))?,
    );
    let mut give_mints = Vec::with_capacity(offer.give_nfts.len());

    // Complete every validation before the first transfer CPI.
    for index in 0..nft_count {
        let offset = index
            .checked_mul(NFT_ACCOUNT_GROUP_LEN)
            .ok_or_else(|| error!(DeskError::ArithmeticOverflow))?;
        let source = remaining_at(ctx.remaining_accounts, offset)?;
        let destination = remaining_at(ctx.remaining_accounts, checked_index(offset, 1)?)?;
        let mint = remaining_at(ctx.remaining_accounts, checked_index(offset, 2)?)?;
        let metadata = remaining_at(ctx.remaining_accounts, checked_index(offset, 3)?)?;
        let allowlist = remaining_at(ctx.remaining_accounts, checked_index(offset, 4)?)?;
        record_unique_economic_account(&mut economic_accounts, source.key)?;
        record_unique_economic_account(&mut economic_accounts, destination.key)?;

        if index == 0 {
            validate_nft_bundle(
                &offer.get,
                source,
                destination,
                mint,
                metadata,
                allowlist,
                &ctx.accounts.taker.key(),
                &offer.maker,
                None,
            )?;
        } else {
            let leg = offer
                .give_nfts
                .get(
                    index
                        .checked_sub(1)
                        .ok_or_else(|| error!(DeskError::ArithmeticOverflow))?,
                )
                .ok_or_else(|| error!(DeskError::InvalidRemainingAccounts))?;
            validate_nft_bundle(
                leg,
                source,
                destination,
                mint,
                metadata,
                allowlist,
                &offer.maker,
                &ctx.accounts.taker.key(),
                Some(ctx.accounts.settlement_authority.key),
            )?;
            give_mints.push(leg.mint);
        }
    }

    let usdc_decimals = if let Some(usdc) = &offer.usdc {
        let source = remaining_at(ctx.remaining_accounts, nft_accounts_len)?;
        let destination =
            remaining_at(ctx.remaining_accounts, checked_index(nft_accounts_len, 1)?)?;
        let mint = remaining_at(ctx.remaining_accounts, checked_index(nft_accounts_len, 2)?)?;
        record_unique_economic_account(&mut economic_accounts, source.key)?;
        record_unique_economic_account(&mut economic_accounts, destination.key)?;
        require_keys_eq!(usdc.mint, config.usdc_mint, DeskError::WrongUsdcMint);
        Some(validate_usdc_bundle(
            source,
            destination,
            mint,
            &config.usdc_mint,
            usdc.amount,
            &offer.maker,
            &ctx.accounts.taker.key(),
            ctx.accounts.settlement_authority.key,
        )?)
    } else {
        None
    };

    // Effects start only after every account, signature and economic invariant
    // has passed. Any later CPI or receipt failure rolls all earlier CPIs back.
    let get_source = remaining_at(ctx.remaining_accounts, 0)?;
    let get_destination = remaining_at(ctx.remaining_accounts, 1)?;
    let get_mint = remaining_at(ctx.remaining_accounts, 2)?;
    transfer_owner_nft(
        &ctx.accounts.token_program,
        get_source,
        get_destination,
        get_mint,
        &ctx.accounts.taker,
    )?;

    for index in 0..offer.give_nfts.len() {
        let offset = index
            .checked_add(1)
            .and_then(|value| value.checked_mul(NFT_ACCOUNT_GROUP_LEN))
            .ok_or_else(|| error!(DeskError::ArithmeticOverflow))?;
        transfer_delegated(
            &ctx.accounts.token_program,
            remaining_at(ctx.remaining_accounts, offset)?,
            remaining_at(ctx.remaining_accounts, checked_index(offset, 1)?)?,
            remaining_at(ctx.remaining_accounts, checked_index(offset, 2)?)?,
            &ctx.accounts.settlement_authority,
            ctx.bumps.settlement_authority,
            1,
            0,
        )?;
    }

    if let (Some(usdc), Some(decimals)) = (&offer.usdc, usdc_decimals) {
        transfer_delegated(
            &ctx.accounts.token_program,
            remaining_at(ctx.remaining_accounts, nft_accounts_len)?,
            remaining_at(ctx.remaining_accounts, checked_index(nft_accounts_len, 1)?)?,
            remaining_at(ctx.remaining_accounts, checked_index(nft_accounts_len, 2)?)?,
            &ctx.accounts.settlement_authority,
            ctx.bumps.settlement_authority,
            usdc.amount,
            decimals,
        )?;
    }

    let fill_account = ctx.accounts.fill_receipt.to_account_info();
    let fill_bump_seed = [fill_bump];
    let fill_seeds: &[&[u8]] = &[FILL_SEED, offer_hash.as_ref(), &fill_bump_seed];
    create_or_claim_pda(
        &ctx.accounts.taker.to_account_info(),
        &fill_account,
        &ctx.accounts.system_program.to_account_info(),
        FillReceipt::SPACE,
        fill_seeds,
    )?;

    let filled_at = ctx.accounts.clock.unix_timestamp;
    let usdc_mint = offer
        .usdc
        .as_ref()
        .map_or(Pubkey::default(), |leg| leg.mint);
    let usdc_amount = offer.usdc.as_ref().map_or(0, |leg| leg.amount);
    let receipt = FillReceipt {
        offer_hash,
        maker: offer.maker,
        taker: ctx.accounts.taker.key(),
        get_mint: offer.get.mint,
        give_nft_count: u16::try_from(offer.give_nfts.len())
            .map_err(|_| error!(DeskError::ArithmeticOverflow))?,
        usdc_mint,
        usdc_amount,
        filled_at,
        bump: fill_bump,
    };
    serialize_program_account(&fill_account, &receipt)?;

    emit!(OfferSettledV1 {
        offer_hash,
        maker: offer.maker,
        taker: ctx.accounts.taker.key(),
        get_mint: offer.get.mint,
        give_mints,
        usdc_mint,
        usdc_amount,
        fee_bps: 0,
        filled_at,
    });
    Ok(())
}

fn remaining_at<'a, 'info>(
    remaining: &'a [AccountInfo<'info>],
    index: usize,
) -> Result<&'a AccountInfo<'info>> {
    remaining
        .get(index)
        .ok_or_else(|| error!(DeskError::InvalidRemainingAccounts))
}

fn checked_index(base: usize, offset: usize) -> Result<usize> {
    base.checked_add(offset)
        .ok_or_else(|| error!(DeskError::ArithmeticOverflow))
}

fn require_unexpired(now_unix: i64, expiry_unix: i64) -> Result<()> {
    require!(now_unix < expiry_unix, DeskError::OfferExpired);
    Ok(())
}

fn record_unique_economic_account(accounts: &mut Vec<Pubkey>, key: &Pubkey) -> Result<()> {
    require!(
        !accounts.iter().any(|existing| existing == key),
        DeskError::DuplicateEconomicAccount
    );
    accounts.push(*key);
    Ok(())
}

fn require_receipt_absent(account: &AccountInfo<'_>, existing_error: DeskError) -> Result<()> {
    if account.owner == &crate::ID {
        return Err(error!(existing_error));
    }
    require_keys_eq!(
        *account.owner,
        anchor_lang::system_program::ID,
        DeskError::InvalidPdaAccount
    );
    require!(account.data_is_empty(), DeskError::InvalidPdaAccount);
    Ok(())
}

fn require_not_cancelled(
    account: &AccountInfo<'_>,
    maker: &Pubkey,
    offer_hash: &[u8; 32],
    expected_bump: u8,
) -> Result<()> {
    if account.owner == &crate::ID {
        let receipt: CancelReceipt = deserialize_program_account(account)?;
        require!(
            receipt.maker == *maker
                && receipt.offer_hash == *offer_hash
                && receipt.bump == expected_bump,
            DeskError::InvalidPdaAccount
        );
        return err!(DeskError::OfferCancelled);
    }
    require_keys_eq!(
        *account.owner,
        anchor_lang::system_program::ID,
        DeskError::InvalidPdaAccount
    );
    require!(account.data_is_empty(), DeskError::InvalidPdaAccount);
    Ok(())
}

fn deserialize_program_account<T: AccountDeserialize>(account: &AccountInfo<'_>) -> Result<T> {
    require_keys_eq!(*account.owner, crate::ID, DeskError::InvalidPdaAccount);
    let data = account
        .try_borrow_data()
        .map_err(|_| error!(DeskError::InvalidPdaAccount))?;
    let mut bytes: &[u8] = &data;
    T::try_deserialize(&mut bytes).map_err(|_| error!(DeskError::InvalidPdaAccount))
}

fn serialize_program_account<T: AccountSerialize>(
    account: &AccountInfo<'_>,
    value: &T,
) -> Result<()> {
    require_keys_eq!(*account.owner, crate::ID, DeskError::InvalidPdaAccount);
    let mut data = account
        .try_borrow_mut_data()
        .map_err(|_| error!(DeskError::AccountSerializationFailed))?;
    let mut destination: &mut [u8] = &mut data;
    value
        .try_serialize(&mut destination)
        .map_err(|_| error!(DeskError::AccountSerializationFailed))
}

fn create_or_claim_pda<'info>(
    payer: &AccountInfo<'info>,
    target: &AccountInfo<'info>,
    system_program_account: &AccountInfo<'info>,
    space: usize,
    signer_seeds: &[&[u8]],
) -> Result<()> {
    require_keys_eq!(
        *target.owner,
        anchor_lang::system_program::ID,
        DeskError::InvalidPdaAccount
    );
    require!(target.data_is_empty(), DeskError::InvalidPdaAccount);
    require!(payer.is_signer, DeskError::InvalidPdaAccount);
    require!(payer.is_writable, DeskError::AccountNotWritable);
    require!(target.is_writable, DeskError::AccountNotWritable);
    require_keys_eq!(
        *system_program_account.key,
        anchor_lang::system_program::ID,
        DeskError::InvalidPdaAccount
    );

    let space_u64 = u64::try_from(space).map_err(|_| error!(DeskError::ArithmeticOverflow))?;
    let rent_lamports = Rent::get()?.minimum_balance(space);
    if target.lamports() == 0 {
        let create = system_instruction::create_account(
            payer.key,
            target.key,
            rent_lamports,
            space_u64,
            &crate::ID,
        );
        invoke_signed(
            &create,
            &[
                payer.clone(),
                target.clone(),
                system_program_account.clone(),
            ],
            &[signer_seeds],
        )?;
        return Ok(());
    }

    // A PDA can be dust-funded before initialization. Claim it safely instead
    // of allowing a third party to grief cancellation/fill receipt creation.
    let top_up = rent_lamports.saturating_sub(target.lamports());
    if top_up > 0 {
        let transfer = system_instruction::transfer(payer.key, target.key, top_up);
        anchor_lang::solana_program::program::invoke(
            &transfer,
            &[
                payer.clone(),
                target.clone(),
                system_program_account.clone(),
            ],
        )?;
    }
    let allocate = system_instruction::allocate(target.key, space_u64);
    invoke_signed(
        &allocate,
        &[target.clone(), system_program_account.clone()],
        &[signer_seeds],
    )?;
    let assign = system_instruction::assign(target.key, &crate::ID);
    invoke_signed(
        &assign,
        &[target.clone(), system_program_account.clone()],
        &[signer_seeds],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_sizes_include_anchor_discriminators() {
        assert_eq!(ProtocolConfig::SPACE, 175);
        assert_eq!(AllowlistEntry::SPACE, 77);
        assert_eq!(MakerState::SPACE, 49);
        assert_eq!(CancelReceipt::SPACE, 81);
        assert_eq!(FillReceipt::SPACE, 187);
    }

    #[test]
    fn configured_classic_capability_is_known() {
        assert_ne!(
            crate::state::CAPABILITY_SETTLE_CLASSIC_SPL & KNOWN_CAPABILITIES,
            0
        );
    }

    #[test]
    fn expiry_equality_is_expired() {
        assert!(require_unexpired(99, 100).is_ok());
        assert!(require_unexpired(100, 100).is_err());
        assert!(require_unexpired(101, 100).is_err());
    }
}
