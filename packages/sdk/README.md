# `@desk/sdk`

Framework-agnostic TypeScript SDK for embedding **Desk Swap** atomic Solana collectible swaps directly into any TCG marketplace.

Works with **any Solana wallet adapter** (`@solana/wallet-adapter-react`, Wallet Standard, Phantom, Backpack, Solflare, Privy, Dynamic) and supports both **contract-only mode** (no backend required) and **full discovery API mode**.

## Quick start (Full Marketplace Mode)

```ts
import { createDeskSwapClient } from '@desk/sdk';

const desk = createDeskSwapClient({
  apiUrl: 'https://api.your-marketplace.example',
  rpcUrl: 'https://api.devnet.solana.com',
  marketplace: 'your_tcg_marketplace',
  wallet, // from useWallet() or Wallet Standard
});

// 1. Read incoming swap offers on a card detail page (no wallet needed)
const { items } = await desk.listOffersForMint(cardMint);

// 2. Create and publish an atomic card + USDC swap offer
const created = await desk.createOffer({
  targetMint: cardMint,
  giveNfts: [{ mint: myVaultedCardMint }],
  usdcAmount: '25.00', // optional USDC sweetener, exact decimal string
  note: 'Open to counter-offers',
  pageUrl: window.location.href,
});

// 3. Accept an offer atomically in one Solana v0 transaction
const settled = await desk.acceptOffer(offerHash);

// 4. Cancel an open offer on-chain
await desk.cancelOffer(offerHash);
```

## Contract-only Mode (Zero Backend)

If your marketplace already stores offers in its own database or relays canonical offer payloads peer-to-peer, omit `apiUrl` and supply `protocol`:

```ts
import { createDeskSwapClient } from '@desk/sdk';

const desk = createDeskSwapClient({
  rpcUrl: 'https://api.devnet.solana.com',
  protocol: {
    cluster: 'devnet',
    clusterGenesisHash: '<CLUSTER_GENESIS_HASH>',
    programId: '<DEPLOYED_PROGRAM_ID>',
    usdcMint: '<VERIFIED_USDC_MINT>',
  },
  wallet,
});

const prepared = await desk.prepareOffer({
  targetMint,
  giveNfts: [{ mint: myCardMint }],
  usdcAmount: '50',
});
```
