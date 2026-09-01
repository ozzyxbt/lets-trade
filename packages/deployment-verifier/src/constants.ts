import { PublicKey } from '@solana/web3.js';

export const BPF_LOADER_UPGRADEABLE_PROGRAM_ID = new PublicKey(
  'BPFLoaderUpgradeab1e11111111111111111111111',
);
export const CLASSIC_SPL_TOKEN_PROGRAM_ID = new PublicKey(
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
);
export const SYSTEM_PROGRAM_ID = new PublicKey('11111111111111111111111111111111');

export const PROTOCOL_CONFIG_SIZE = 175;
export const ALLOWLIST_ENTRY_SIZE = 77;
export const CLASSIC_SPL_MINT_SIZE = 82;
export const KNOWN_CAPABILITIES = 0b11;
export const SCAFFOLD_PROGRAM_ID = '7b65PDRrqdsUuuAfcyBytzRUEVWae8kegi5Fyp1qJx6j';

export const REQUIRED_IDL_INSTRUCTIONS = [
  'advance_min_nonce',
  'cancel_offer',
  'fill_offer',
  'init_maker_state',
  'initialize_config',
  'set_pause',
  'upsert_allowlist',
] as const;
