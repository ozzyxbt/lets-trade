use anchor_lang::prelude::*;
use anchor_lang::solana_program::{program_option::COption, program_pack::Pack};
use anchor_spl::{
    metadata::{
        mpl_token_metadata::{self, types::TokenStandard},
        MetadataAccount,
    },
    token::{self, spl_token, Token, TransferChecked},
};

use crate::{
    error::DeskError,
    hash::CanonicalNftLeg,
    state::{
        AllowlistEntry, ALLOWLIST_KIND_MINT, ALLOWLIST_KIND_VERIFIED_COLLECTION, ALLOWLIST_SEED,
        CAPABILITY_SETTLE_CLASSIC_SPL,
    },
};

pub const NFT_ACCOUNT_GROUP_LEN: usize = 5;
pub const USDC_ACCOUNT_GROUP_LEN: usize = 3;

fn require_classic_token_owner(account: &AccountInfo<'_>) -> Result<()> {
    require_keys_eq!(
        *account.owner,
        spl_token::ID,
        DeskError::WrongTokenAccountProgram
    );
    Ok(())
}

fn unpack_mint(account: &AccountInfo<'_>) -> Result<spl_token::state::Mint> {
    require_classic_token_owner(account)?;
    let data = account
        .try_borrow_data()
        .map_err(|_| error!(DeskError::InvalidMintAccount))?;
    spl_token::state::Mint::unpack(&data).map_err(|_| error!(DeskError::InvalidMintAccount))
}

fn unpack_token_account(account: &AccountInfo<'_>) -> Result<spl_token::state::Account> {
    require_classic_token_owner(account)?;
    let data = account
        .try_borrow_data()
        .map_err(|_| error!(DeskError::InvalidTokenAccount))?;
    let token_account = spl_token::state::Account::unpack(&data)
        .map_err(|_| error!(DeskError::InvalidTokenAccount))?;
    require!(
        token_account.state == spl_token::state::AccountState::Initialized,
        DeskError::InvalidTokenAccount
    );
    Ok(token_account)
}

fn parse_metadata(metadata_account: &AccountInfo<'_>, mint: &Pubkey) -> Result<MetadataAccount> {
    require_keys_eq!(
        *metadata_account.owner,
        mpl_token_metadata::ID,
        DeskError::InvalidMetadata
    );
    let (expected_metadata, _) = Pubkey::find_program_address(
        &[b"metadata", mpl_token_metadata::ID.as_ref(), mint.as_ref()],
        &mpl_token_metadata::ID,
    );
    require_keys_eq!(
        expected_metadata,
        *metadata_account.key,
        DeskError::WrongMetadataPda
    );
    let data = metadata_account
        .try_borrow_data()
        .map_err(|_| error!(DeskError::InvalidMetadata))?;
    let mut bytes: &[u8] = &data;
    let metadata = MetadataAccount::try_deserialize(&mut bytes)
        .map_err(|_| error!(DeskError::InvalidMetadata))?;
    require_keys_eq!(metadata.mint, *mint, DeskError::InvalidMetadata);

    // Legacy MetadataV1 accounts can have no token_standard. Supply=1 and
    // decimals=0 are independently enforced below. All explicit fungible and
    // programmable variants fail closed.
    match metadata.token_standard {
        None | Some(TokenStandard::NonFungible) | Some(TokenStandard::NonFungibleEdition) => {}
        _ => return err!(DeskError::UnsupportedNftStandard),
    }
    Ok(metadata)
}

fn parse_allowlist_entry(account: &AccountInfo<'_>) -> Result<AllowlistEntry> {
    require_keys_eq!(*account.owner, crate::ID, DeskError::AssetNotAllowlisted);
    let data = account
        .try_borrow_data()
        .map_err(|_| error!(DeskError::AssetNotAllowlisted))?;
    let mut bytes: &[u8] = &data;
    AllowlistEntry::try_deserialize(&mut bytes).map_err(|_| error!(DeskError::AssetNotAllowlisted))
}

fn validate_allowlist(
    account: &AccountInfo<'_>,
    mint: &Pubkey,
    metadata: &MetadataAccount,
) -> Result<()> {
    let entry = parse_allowlist_entry(account)?;
    require!(entry.active, DeskError::AssetNotAllowlisted);
    require!(
        entry.capabilities & CAPABILITY_SETTLE_CLASSIC_SPL != 0,
        DeskError::AssetNotAllowlisted
    );

    let authorized = match entry.kind {
        ALLOWLIST_KIND_MINT => entry.key == *mint,
        ALLOWLIST_KIND_VERIFIED_COLLECTION => metadata
            .collection
            .as_ref()
            .is_some_and(|collection| collection.verified && collection.key == entry.key),
        _ => false,
    };
    require!(authorized, DeskError::WrongAllowlistEntry);

    let (expected, expected_bump) = Pubkey::find_program_address(
        &[ALLOWLIST_SEED, &[entry.kind], entry.key.as_ref()],
        &crate::ID,
    );
    require_keys_eq!(expected, *account.key, DeskError::WrongAllowlistEntry);
    require!(entry.bump == expected_bump, DeskError::WrongAllowlistEntry);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn validate_nft_bundle(
    leg: &CanonicalNftLeg,
    source: &AccountInfo<'_>,
    destination: &AccountInfo<'_>,
    mint_account: &AccountInfo<'_>,
    metadata_account: &AccountInfo<'_>,
    allowlist_account: &AccountInfo<'_>,
    expected_source_owner: &Pubkey,
    expected_destination_owner: &Pubkey,
    settlement_authority: Option<&Pubkey>,
) -> Result<()> {
    require_keys_eq!(
        leg.token_program,
        spl_token::ID,
        DeskError::UnsupportedTokenProgram
    );
    require!(
        source.is_writable && destination.is_writable,
        DeskError::AccountNotWritable
    );
    require_keys_neq!(
        *source.key,
        *destination.key,
        DeskError::DuplicateEconomicAccount
    );
    require_keys_eq!(*mint_account.key, leg.mint, DeskError::WrongTokenMint);

    let mint = unpack_mint(mint_account)?;
    require!(mint.is_initialized, DeskError::InvalidMintAccount);
    require!(
        mint.supply == 1 && mint.decimals == 0,
        DeskError::InvalidNftMint
    );

    let source_state = unpack_token_account(source)?;
    let destination_state = unpack_token_account(destination)?;
    require_keys_eq!(source_state.mint, leg.mint, DeskError::WrongTokenMint);
    require_keys_eq!(destination_state.mint, leg.mint, DeskError::WrongTokenMint);
    require_keys_eq!(
        source_state.owner,
        *expected_source_owner,
        DeskError::WrongTokenOwner
    );
    require_keys_eq!(
        destination_state.owner,
        *expected_destination_owner,
        DeskError::WrongTokenOwner
    );
    require!(source_state.amount == 1, DeskError::WrongNftAmount);
    require!(
        destination_state.amount == 0,
        DeskError::NftDestinationNotEmpty
    );

    if let Some(authority) = settlement_authority {
        require!(
            source_state.delegate == COption::Some(*authority),
            DeskError::MissingDelegate
        );
        require!(
            source_state.delegated_amount >= 1,
            DeskError::InsufficientDelegatedAmount
        );
    }

    let metadata = parse_metadata(metadata_account, &leg.mint)?;
    validate_allowlist(allowlist_account, &leg.mint, &metadata)
}

#[allow(clippy::too_many_arguments)]
pub fn validate_usdc_bundle(
    source: &AccountInfo<'_>,
    destination: &AccountInfo<'_>,
    mint_account: &AccountInfo<'_>,
    expected_mint: &Pubkey,
    amount: u64,
    maker: &Pubkey,
    taker: &Pubkey,
    settlement_authority: &Pubkey,
) -> Result<u8> {
    require!(amount > 0, DeskError::ZeroUsdcAmount);
    require!(
        source.is_writable && destination.is_writable,
        DeskError::AccountNotWritable
    );
    require_keys_neq!(
        *source.key,
        *destination.key,
        DeskError::DuplicateEconomicAccount
    );
    require_keys_eq!(*mint_account.key, *expected_mint, DeskError::WrongUsdcMint);

    let mint = unpack_mint(mint_account)?;
    require!(mint.is_initialized, DeskError::InvalidMintAccount);
    // A zero-decimal, single-supply mint cannot masquerade as the configured
    // fungible settlement mint.
    require!(
        mint.decimals > 0 || mint.supply > 1,
        DeskError::InvalidMintAccount
    );

    let source_state = unpack_token_account(source)?;
    let destination_state = unpack_token_account(destination)?;
    require_keys_eq!(source_state.mint, *expected_mint, DeskError::WrongUsdcMint);
    require_keys_eq!(
        destination_state.mint,
        *expected_mint,
        DeskError::WrongUsdcMint
    );
    require_keys_eq!(source_state.owner, *maker, DeskError::WrongTokenOwner);
    require_keys_eq!(destination_state.owner, *taker, DeskError::WrongTokenOwner);
    require!(
        source_state.amount >= amount,
        DeskError::InsufficientUsdcBalance
    );
    require!(
        source_state.delegate == COption::Some(*settlement_authority),
        DeskError::MissingDelegate
    );
    require!(
        source_state.delegated_amount >= amount,
        DeskError::InsufficientDelegatedAmount
    );
    Ok(mint.decimals)
}

pub fn transfer_owner_nft<'info>(
    token_program: &Program<'info, Token>,
    source: &AccountInfo<'info>,
    destination: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    owner: &Signer<'info>,
) -> Result<()> {
    let accounts = TransferChecked {
        from: source.clone(),
        mint: mint.clone(),
        to: destination.clone(),
        authority: owner.to_account_info(),
    };
    token::transfer_checked(
        CpiContext::new(token_program.to_account_info(), accounts),
        1,
        0,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn transfer_delegated<'info>(
    token_program: &Program<'info, Token>,
    source: &AccountInfo<'info>,
    destination: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    settlement_authority: &UncheckedAccount<'info>,
    authority_bump: u8,
    amount: u64,
    decimals: u8,
) -> Result<()> {
    let accounts = TransferChecked {
        from: source.clone(),
        mint: mint.clone(),
        to: destination.clone(),
        authority: settlement_authority.to_account_info(),
    };
    let bump_seed = [authority_bump];
    let authority_seeds: &[&[u8]] = &[crate::state::AUTHORITY_SEED, &bump_seed];
    token::transfer_checked(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            accounts,
            &[authority_seeds],
        ),
        amount,
        decimals,
    )
}
