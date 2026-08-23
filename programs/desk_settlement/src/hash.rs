use anchor_lang::prelude::*;
use solana_program::{
    ed25519_program,
    hash::hashv,
    instruction::Instruction,
    sysvar::instructions::{load_current_index_checked, load_instruction_at_checked},
};

use crate::error::DeskError;

pub const CANONICAL_DOMAIN_TAG: &[u8; 10] = b"DESK_OFFER";
pub const CANONICAL_SCHEMA_VERSION: u16 = 1;
pub const OFFER_SIGNATURE_DOMAIN_TAG: &[u8; 15] = b"DESK_OFFER_HASH";
pub const OFFER_SIGNATURE_ENVELOPE_VERSION: u8 = 1;
pub const OFFER_SIGNATURE_ENVELOPE_LEN: usize = OFFER_SIGNATURE_DOMAIN_TAG.len() + 1 + 32;
const OFFER_SIGNATURE_VERSION_OFFSET: usize = 15;
const OFFER_SIGNATURE_HASH_OFFSET: usize = 16;

const ED25519_HEADER_LEN: usize = 16;
// @solana/web3.js 1.x and the Solana SDK put the public key first, followed by
// the signature and then the message.
const ED25519_PUBLIC_KEY_OFFSET: u16 = ED25519_HEADER_LEN as u16;
const ED25519_SIGNATURE_OFFSET: u16 = ED25519_PUBLIC_KEY_OFFSET + 32;
const ED25519_MESSAGE_OFFSET: u16 = ED25519_SIGNATURE_OFFSET + 64;
const CURRENT_INSTRUCTION: u16 = u16::MAX;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CanonicalNftLeg {
    pub mint: Pubkey,
    pub token_program: Pubkey,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CanonicalUsdcLeg {
    pub mint: Pubkey,
    pub amount: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CanonicalOfferV1 {
    pub cluster_genesis_hash: [u8; 32],
    pub program_id: Pubkey,
    pub maker: Pubkey,
    pub taker: Option<Pubkey>,
    pub get: CanonicalNftLeg,
    pub give_nfts: Vec<CanonicalNftLeg>,
    pub usdc: Option<CanonicalUsdcLeg>,
    pub expiry_unix: i64,
    pub nonce: u64,
    pub salt: [u8; 32],
}

struct Reader<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, offset: 0 }
    }

    fn read_array<const N: usize>(&mut self) -> Result<[u8; N]> {
        let end = self
            .offset
            .checked_add(N)
            .ok_or_else(|| error!(DeskError::ArithmeticOverflow))?;
        let slice = self
            .bytes
            .get(self.offset..end)
            .ok_or_else(|| error!(DeskError::MalformedCanonicalOffer))?;
        let value =
            <[u8; N]>::try_from(slice).map_err(|_| error!(DeskError::MalformedCanonicalOffer))?;
        self.offset = end;
        Ok(value)
    }

    fn read_u8(&mut self) -> Result<u8> {
        Ok(self.read_array::<1>()?[0])
    }

    fn read_flag(&mut self) -> Result<bool> {
        match self.read_u8()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => err!(DeskError::InvalidPresenceFlag),
        }
    }

    fn read_u16(&mut self) -> Result<u16> {
        Ok(u16::from_le_bytes(self.read_array()?))
    }

    fn read_u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.read_array()?))
    }

    fn read_i64(&mut self) -> Result<i64> {
        Ok(i64::from_le_bytes(self.read_array()?))
    }

    fn read_pubkey(&mut self) -> Result<Pubkey> {
        Ok(Pubkey::new_from_array(self.read_array()?))
    }

    fn finish(self) -> Result<()> {
        require!(
            self.offset == self.bytes.len(),
            DeskError::MalformedCanonicalOffer
        );
        Ok(())
    }
}

/// Strict V1 parser for the signed manual layout. It deliberately does not use
/// Borsh so its byte contract stays identical to the browser-safe TS codec.
pub fn parse_canonical_offer(bytes: &[u8]) -> Result<CanonicalOfferV1> {
    let mut reader = Reader::new(bytes);
    require!(
        reader.read_array::<10>()? == *CANONICAL_DOMAIN_TAG,
        DeskError::InvalidCanonicalDomain
    );
    require!(
        reader.read_u16()? == CANONICAL_SCHEMA_VERSION,
        DeskError::UnsupportedCanonicalVersion
    );

    let cluster_genesis_hash = reader.read_array()?;
    let program_id = reader.read_pubkey()?;
    let maker = reader.read_pubkey()?;
    let taker = if reader.read_flag()? {
        Some(reader.read_pubkey()?)
    } else {
        None
    };
    let get = CanonicalNftLeg {
        mint: reader.read_pubkey()?,
        token_program: reader.read_pubkey()?,
    };

    let give_nft_count = usize::from(reader.read_u16()?);
    let mut give_nfts = Vec::with_capacity(give_nft_count);
    let mut previous_mint: Option<[u8; 32]> = None;
    for _ in 0..give_nft_count {
        let mint_bytes = reader.read_array::<32>()?;
        if let Some(previous) = previous_mint {
            require!(previous < mint_bytes, DeskError::NonCanonicalGiveOrder);
        }
        previous_mint = Some(mint_bytes);
        give_nfts.push(CanonicalNftLeg {
            mint: Pubkey::new_from_array(mint_bytes),
            token_program: reader.read_pubkey()?,
        });
    }

    let usdc = if reader.read_flag()? {
        let mint = reader.read_pubkey()?;
        let amount = reader.read_u64()?;
        require!(amount > 0, DeskError::ZeroUsdcAmount);
        Some(CanonicalUsdcLeg { mint, amount })
    } else {
        None
    };
    let expiry_unix = reader.read_i64()?;
    let nonce = reader.read_u64()?;
    let salt = reader.read_array()?;
    reader.finish()?;

    require!(
        !give_nfts.is_empty() || usdc.is_some(),
        DeskError::EmptyGive
    );
    for leg in &give_nfts {
        require!(leg.mint != get.mint, DeskError::DuplicateMint);
    }
    if let Some(usdc_leg) = &usdc {
        require!(usdc_leg.mint != get.mint, DeskError::DuplicateMint);
        for leg in &give_nfts {
            require!(leg.mint != usdc_leg.mint, DeskError::DuplicateMint);
        }
    }

    Ok(CanonicalOfferV1 {
        cluster_genesis_hash,
        program_id,
        maker,
        taker,
        get,
        give_nfts,
        usdc,
        expiry_unix,
        nonce,
        salt,
    })
}

pub fn canonical_offer_hash(bytes: &[u8]) -> [u8; 32] {
    hashv(&[bytes]).to_bytes()
}

/// Compact, domain-separated message signed by the maker and verified by the
/// Ed25519 precompile. The hash still commits to every canonical V1 byte,
/// including the cluster genesis hash and settlement program id.
pub fn offer_signature_envelope(offer_hash: &[u8; 32]) -> [u8; OFFER_SIGNATURE_ENVELOPE_LEN] {
    let mut envelope = [0_u8; OFFER_SIGNATURE_ENVELOPE_LEN];
    envelope[..OFFER_SIGNATURE_VERSION_OFFSET].copy_from_slice(OFFER_SIGNATURE_DOMAIN_TAG);
    envelope[OFFER_SIGNATURE_VERSION_OFFSET] = OFFER_SIGNATURE_ENVELOPE_VERSION;
    envelope[OFFER_SIGNATURE_HASH_OFFSET..].copy_from_slice(offer_hash);
    envelope
}

fn read_u16_at(data: &[u8], offset: usize) -> Result<u16> {
    let end = offset
        .checked_add(2)
        .ok_or_else(|| error!(DeskError::ArithmeticOverflow))?;
    let bytes = data
        .get(offset..end)
        .ok_or_else(|| error!(DeskError::InvalidEd25519Instruction))?;
    let value =
        <[u8; 2]>::try_from(bytes).map_err(|_| error!(DeskError::InvalidEd25519Instruction))?;
    Ok(u16::from_le_bytes(value))
}

/// Requires the immediately preceding instruction to be the SDK's canonical,
/// self-contained, one-signature Ed25519 verification instruction. Requiring
/// `u16::MAX` instruction references prevents offsets from pointing at some
/// other transaction instruction.
pub fn verify_preceding_ed25519(
    instructions_sysvar: &AccountInfo<'_>,
    maker: &Pubkey,
    offer_hash: &[u8; 32],
) -> Result<()> {
    let current_index = load_current_index_checked(instructions_sysvar)
        .map_err(|_| error!(DeskError::InvalidEd25519Instruction))?;
    let current_instruction =
        load_instruction_at_checked(usize::from(current_index), instructions_sysvar)
            .map_err(|_| error!(DeskError::InvalidEd25519Instruction))?;
    require_keys_eq!(
        current_instruction.program_id,
        crate::ID,
        DeskError::InvalidEd25519Instruction
    );
    let previous_index = current_index
        .checked_sub(1)
        .ok_or_else(|| error!(DeskError::InvalidEd25519Instruction))?;
    let instruction = load_instruction_at_checked(usize::from(previous_index), instructions_sysvar)
        .map_err(|_| error!(DeskError::InvalidEd25519Instruction))?;

    let signature_envelope = offer_signature_envelope(offer_hash);
    verify_ed25519_instruction(&instruction, maker, &signature_envelope)
}

fn verify_ed25519_instruction(
    instruction: &Instruction,
    maker: &Pubkey,
    expected_message: &[u8],
) -> Result<()> {
    require_keys_eq!(
        instruction.program_id,
        ed25519_program::ID,
        DeskError::InvalidEd25519Instruction
    );
    require!(
        instruction.accounts.is_empty(),
        DeskError::InvalidEd25519Instruction
    );
    require!(
        instruction.data.first() == Some(&1) && instruction.data.get(1) == Some(&0),
        DeskError::InvalidEd25519Instruction
    );

    let signature_offset = read_u16_at(&instruction.data, 2)?;
    let signature_instruction = read_u16_at(&instruction.data, 4)?;
    let public_key_offset = read_u16_at(&instruction.data, 6)?;
    let public_key_instruction = read_u16_at(&instruction.data, 8)?;
    let message_offset = read_u16_at(&instruction.data, 10)?;
    let message_size = read_u16_at(&instruction.data, 12)?;
    let message_instruction = read_u16_at(&instruction.data, 14)?;

    let expected_message_len = u16::try_from(expected_message.len())
        .map_err(|_| error!(DeskError::InvalidEd25519Instruction))?;
    require!(
        signature_offset == ED25519_SIGNATURE_OFFSET
            && public_key_offset == ED25519_PUBLIC_KEY_OFFSET
            && message_offset == ED25519_MESSAGE_OFFSET
            && signature_instruction == CURRENT_INSTRUCTION
            && public_key_instruction == CURRENT_INSTRUCTION
            && message_instruction == CURRENT_INSTRUCTION
            && message_size == expected_message_len,
        DeskError::InvalidEd25519Instruction
    );

    let expected_len = usize::from(ED25519_MESSAGE_OFFSET)
        .checked_add(expected_message.len())
        .ok_or_else(|| error!(DeskError::ArithmeticOverflow))?;
    require!(
        instruction.data.len() == expected_len,
        DeskError::InvalidEd25519Instruction
    );

    let signature_start = usize::from(signature_offset);
    let signature_end = signature_start
        .checked_add(64)
        .ok_or_else(|| error!(DeskError::ArithmeticOverflow))?;
    instruction
        .data
        .get(signature_start..signature_end)
        .ok_or_else(|| error!(DeskError::InvalidEd25519Instruction))?;

    let public_key_start = usize::from(public_key_offset);
    let public_key_end = public_key_start
        .checked_add(32)
        .ok_or_else(|| error!(DeskError::ArithmeticOverflow))?;
    let embedded_public_key = instruction
        .data
        .get(public_key_start..public_key_end)
        .ok_or_else(|| error!(DeskError::InvalidEd25519Instruction))?;
    require!(
        embedded_public_key == maker.as_ref(),
        DeskError::SignatureMismatch
    );

    let message_start = usize::from(message_offset);
    let embedded_message = instruction
        .data
        .get(message_start..expected_len)
        .ok_or_else(|| error!(DeskError::InvalidEd25519Instruction))?;
    require!(
        embedded_message == expected_message,
        DeskError::SignatureMismatch
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TYPESCRIPT_GOLDEN_VECTORS: &str =
        include_str!("../../../packages/domain/test-vectors/canonical-offers.v1.json");

    fn hex_nibble(value: u8) -> Option<u8> {
        match value {
            b'0'..=b'9' => value.checked_sub(b'0'),
            b'a'..=b'f' => value.checked_sub(b'a')?.checked_add(10),
            b'A'..=b'F' => value.checked_sub(b'A')?.checked_add(10),
            _ => None,
        }
    }

    fn decode_hex(value: &str) -> Option<Vec<u8>> {
        if !value.len().is_multiple_of(2) {
            return None;
        }
        let mut result = Vec::with_capacity(value.len() / 2);
        for pair in value.as_bytes().chunks_exact(2) {
            let high = hex_nibble(pair[0])?;
            let low = hex_nibble(pair[1])?;
            result.push((high << 4) | low);
        }
        Some(result)
    }

    fn json_values<'a>(source: &'a str, property: &str) -> Vec<&'a str> {
        let marker = format!("\"{property}\": \"");
        source
            .split(&marker)
            .skip(1)
            .filter_map(|tail| tail.split('"').next())
            .collect()
    }

    fn first_golden_vector_bytes() -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(CANONICAL_DOMAIN_TAG);
        bytes.extend_from_slice(&CANONICAL_SCHEMA_VERSION.to_le_bytes());
        bytes.extend_from_slice(&[1; 32]);
        bytes.extend_from_slice(&[2; 32]);
        bytes.extend_from_slice(&[3; 32]);
        bytes.push(0);
        bytes.extend_from_slice(&[4; 32]);
        bytes.extend_from_slice(&[5; 32]);
        bytes.extend_from_slice(&0_u16.to_le_bytes());
        bytes.push(1);
        bytes.extend_from_slice(&[6; 32]);
        bytes.extend_from_slice(&0x0102_0304_0506_0708_u64.to_le_bytes());
        bytes.extend_from_slice(&2_000_000_000_i64.to_le_bytes());
        bytes.extend_from_slice(&0_u64.to_le_bytes());
        bytes.extend_from_slice(&[0; 32]);
        bytes
    }

    #[test]
    fn matches_typescript_zero_nft_usdc_golden_vector() {
        let bytes = first_golden_vector_bytes();
        let offer = parse_canonical_offer(&bytes);
        assert!(offer.is_ok());
        if let Ok(parsed) = offer {
            assert_eq!(parsed.maker, Pubkey::new_from_array([3; 32]));
            assert_eq!(parsed.give_nfts.len(), 0);
            assert_eq!(
                parsed.usdc.map(|leg| leg.amount),
                Some(0x0102_0304_0506_0708)
            );
        }
        assert_eq!(
            canonical_offer_hash(&bytes),
            [
                0x4d, 0x91, 0x63, 0x42, 0x92, 0x17, 0xd0, 0xeb, 0x22, 0x0d, 0x55, 0xc0, 0x5e, 0x9f,
                0x0f, 0xb3, 0x81, 0x32, 0xc1, 0x65, 0x00, 0xad, 0x2e, 0x13, 0xc9, 0x93, 0xda, 0x62,
                0x47, 0xcc, 0x55, 0x1b,
            ]
        );
    }

    #[test]
    fn parses_and_hashes_every_committed_typescript_golden_vector() {
        let canonical_hex = json_values(TYPESCRIPT_GOLDEN_VECTORS, "canonicalHex");
        let hash_hex = json_values(TYPESCRIPT_GOLDEN_VECTORS, "offerHashHex");
        assert_eq!(canonical_hex.len(), 3);
        assert_eq!(hash_hex.len(), 3);

        for (canonical, expected_hash) in canonical_hex.iter().zip(hash_hex) {
            let canonical_bytes = decode_hex(canonical);
            let hash_bytes = decode_hex(expected_hash);
            assert!(canonical_bytes.is_some());
            assert!(hash_bytes.is_some());
            if let (Some(bytes), Some(expected)) = (canonical_bytes, hash_bytes) {
                assert!(parse_canonical_offer(&bytes).is_ok());
                assert_eq!(canonical_offer_hash(&bytes).as_slice(), expected.as_slice());
            }
        }
    }

    #[test]
    fn accepts_exact_web3_ed25519_layout_and_rejects_swapped_offsets() {
        fn write_u16(data: &mut [u8], offset: usize, value: u16) {
            data[offset..offset + 2].copy_from_slice(&value.to_le_bytes());
        }

        let maker = Pubkey::new_from_array([3; 32]);
        let signature = [7; 64];
        let message = b"canonical message";
        let mut data = vec![0; usize::from(ED25519_MESSAGE_OFFSET) + message.len()];
        data[0] = 1;
        data[1] = 0;
        write_u16(&mut data, 2, ED25519_SIGNATURE_OFFSET);
        write_u16(&mut data, 4, CURRENT_INSTRUCTION);
        write_u16(&mut data, 6, ED25519_PUBLIC_KEY_OFFSET);
        write_u16(&mut data, 8, CURRENT_INSTRUCTION);
        write_u16(&mut data, 10, ED25519_MESSAGE_OFFSET);
        let message_len = u16::try_from(message.len());
        assert!(message_len.is_ok());
        if let Ok(length) = message_len {
            write_u16(&mut data, 12, length);
        }
        write_u16(&mut data, 14, CURRENT_INSTRUCTION);
        data[usize::from(ED25519_PUBLIC_KEY_OFFSET)..usize::from(ED25519_SIGNATURE_OFFSET)]
            .copy_from_slice(maker.as_ref());
        data[usize::from(ED25519_SIGNATURE_OFFSET)..usize::from(ED25519_MESSAGE_OFFSET)]
            .copy_from_slice(&signature);
        data[usize::from(ED25519_MESSAGE_OFFSET)..].copy_from_slice(message);

        let instruction = Instruction {
            program_id: ed25519_program::ID,
            accounts: Vec::new(),
            data,
        };
        assert!(verify_ed25519_instruction(&instruction, &maker, message).is_ok());

        let mut swapped = instruction;
        write_u16(&mut swapped.data, 2, ED25519_PUBLIC_KEY_OFFSET);
        write_u16(&mut swapped.data, 6, ED25519_SIGNATURE_OFFSET);
        assert!(verify_ed25519_instruction(&swapped, &maker, message).is_err());
    }

    #[test]
    fn signature_envelope_is_compact_and_binds_the_canonical_hash() {
        let canonical = first_golden_vector_bytes();
        let offer_hash = canonical_offer_hash(&canonical);
        let envelope = offer_signature_envelope(&offer_hash);

        assert_eq!(envelope.len(), 48);
        assert_eq!(
            &envelope[..OFFER_SIGNATURE_VERSION_OFFSET],
            OFFER_SIGNATURE_DOMAIN_TAG
        );
        assert_eq!(
            envelope[OFFER_SIGNATURE_VERSION_OFFSET],
            OFFER_SIGNATURE_ENVELOPE_VERSION
        );
        assert_eq!(
            &envelope[OFFER_SIGNATURE_HASH_OFFSET..],
            offer_hash.as_slice()
        );
        assert_eq!(
            envelope.as_slice(),
            decode_hex(
                "4445534b5f4f464645525f48415348014d9163429217d0eb220d55c05e9f0fb38132c16500ad2e13c993da6247cc551b"
            )
            .as_deref()
            .unwrap_or_default()
        );

        let mut changed = canonical;
        if let Some(last) = changed.last_mut() {
            *last ^= 1;
        }
        assert_ne!(
            envelope,
            offer_signature_envelope(&canonical_offer_hash(&changed))
        );
    }

    #[test]
    fn rejects_trailing_bytes_bad_flags_and_zero_usdc() {
        let canonical = first_golden_vector_bytes();

        let mut trailing = canonical.clone();
        trailing.push(0);
        assert!(parse_canonical_offer(&trailing).is_err());

        let mut bad_flag = canonical.clone();
        bad_flag[108] = 2;
        assert!(parse_canonical_offer(&bad_flag).is_err());

        let mut zero_usdc = canonical;
        zero_usdc[208..216].copy_from_slice(&0_u64.to_le_bytes());
        assert!(parse_canonical_offer(&zero_usdc).is_err());
    }

    #[test]
    fn rejects_unsorted_and_cross_side_duplicate_nfts() {
        fn two_nft_bytes(first: u8, second: u8) -> Vec<u8> {
            let mut bytes = Vec::new();
            bytes.extend_from_slice(CANONICAL_DOMAIN_TAG);
            bytes.extend_from_slice(&CANONICAL_SCHEMA_VERSION.to_le_bytes());
            bytes.extend_from_slice(&[1; 32]);
            bytes.extend_from_slice(&[2; 32]);
            bytes.extend_from_slice(&[3; 32]);
            bytes.push(0);
            bytes.extend_from_slice(&[4; 32]);
            bytes.extend_from_slice(&[5; 32]);
            bytes.extend_from_slice(&2_u16.to_le_bytes());
            bytes.extend_from_slice(&[first; 32]);
            bytes.extend_from_slice(&[5; 32]);
            bytes.extend_from_slice(&[second; 32]);
            bytes.extend_from_slice(&[5; 32]);
            bytes.push(0);
            bytes.extend_from_slice(&2_000_000_000_i64.to_le_bytes());
            bytes.extend_from_slice(&1_u64.to_le_bytes());
            bytes.extend_from_slice(&[9; 32]);
            bytes
        }

        assert!(parse_canonical_offer(&two_nft_bytes(8, 6)).is_err());
        assert!(parse_canonical_offer(&two_nft_bytes(4, 6)).is_err());
    }
}
