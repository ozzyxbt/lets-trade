# TCG Marketplace Integration Guide

Desk Swap is designed so **any Solana TCG / vaulted collectibles marketplace** can add trustless, atomic card-for-card and card-plus-USDC swaps to its own website as a **drop-in library service** — with **0% protocol fees**, **zero custody**, and **strict collection-contract scoping**.

A marketplace simply installs `@desk/sdk` / `@desk/widget`, passes its **verified collection / contract addresses (`collections`)** and its own **card page URL template (`cardUrlTemplate`)**, and Desk Swap automatically:

- surfaces **only NFTs belonging to those collection contracts** (both server-side via `GET /v1/assets?collections=...` and fail-closed client-side), and
- routes every card shown inside Offers, Make Offer, and Inbox **directly back to your own marketplace's card detail page**.

Because every marketplace has different UI and backend preferences, Desk Swap supports **three progressive integration tiers**. Start with whichever fits your architecture.

---

## Tier 1 — Contract-Only (Zero Backend)

If your marketplace already has its own database, order/offer storage, and frontend components, you only need the on-chain settlement program (`programs/desk_settlement`) plus `@desk/sdk` (or `@desk/solana-client` directly).

```ts
import { createDeskSwapClient } from '@desk/sdk';

const desk = createDeskSwapClient({
  rpcUrl: 'https://api.devnet.solana.com',
  protocol: {
    cluster: 'devnet',
    clusterGenesisHash: '<CLUSTER_GENESIS_HASH>',
    programId: '<DEPLOYED_PROGRAM_ID>',
    usdcMint: '<VERIFIED_USDC_MINT>',
    maxGiveNfts: 2,
  },
  wallet, // from @solana/wallet-adapter-react, Privy, Dynamic, or Wallet Standard
});

// Maker: build approval tx + frozen ALT + 48-byte Ed25519 signature (publish: false)
const created = await desk.createOffer(
  {
    targetMint: targetCardMint,
    giveNfts: [{ mint: makerCardMint }],
    usdcAmount: '25.00', // exact decimal string, never JS floating point
  },
  { publish: false },
);

// Store `created` JSON in your own backend database, then pass it to the card owner:
const settled = await desk.acceptOffer({
  canonicalBytesBase64: created.canonicalBytesBase64,
  makerSignatureBase58: created.makerSignatureBase58,
  sourceAccounts: /* maker token accounts */,
  lookupTable: created.lookupTable,
});
```

**Why this works cleanly:**

- On-chain settlement (`desk_settlement.fill_offer`) verifies the maker's Ed25519 signature, allowlist proofs, expiry, maker minimum nonce, fill/cancel receipts, and executes all NFT + USDC transfers atomically in a single v0 Solana transaction.
- Your marketplace never holds private keys or custody of funds/cards.

---

## Tier 2 — Headless SDK + React Hooks (Custom Marketplace UI)

Keep 100% of your marketplace's design system while letting Desk Swap handle canonical encoding, wallet signing, frozen Address Lookup Tables, simulation, and offer discovery:

```tsx
import { useWallet } from '@solana/wallet-adapter-react';
import { DeskSwapProvider, useAssetOffers, useDeskSwapActions } from '@desk/widget';

export function MarketplaceApp({ children }: { children: React.ReactNode }) {
  const wallet = useWallet();
  return (
    <DeskSwapProvider
      options={{
        apiUrl: 'https://desk-api.yourmarketplace.com',
        rpcUrl: 'https://api.devnet.solana.com',
        marketplace: 'your_marketplace_slug',
      }}
      wallet={wallet}
    >
      {children}
    </DeskSwapProvider>
  );
}

export function CardOffersSection({ mint }: { mint: string }) {
  // Works even when no wallet is connected
  const { data, loading, refresh } = useAssetOffers(mint);
  const { acceptOffer, busy, stage } = useDeskSwapActions();

  if (loading) return <p>Loading swap offers…</p>;
  return (
    <div>
      {data?.items.map((offer) => (
        <div key={offer.offerHash}>
          <span>Maker: {offer.maker}</span>
          <button
            disabled={busy}
            onClick={async () => {
              await acceptOffer(offer.offerHash);
              await refresh();
            }}
          >
            {busy ? stage : 'Accept Atomic Swap'}
          </button>
        </div>
      ))}
    </div>
  );
}
```

---

## Tier 3 — Drop-in UI Widget (5-Minute Embed)

### Option 3A — React Drop-in Panel (`<DeskSwapPanel />`)

Drop the full Offers / Make Offer / Inbox panel straight onto your card detail page:

```tsx
import { DeskSwapPanel, DeskSwapProvider } from '@desk/widget';

<DeskSwapProvider
  options={{
    apiUrl: 'https://api.your-marketplace.example',
    rpcUrl: 'https://api.devnet.solana.com',
    marketplace: 'your_marketplace_slug',
    // Only NFTs belonging to your collection contracts will be shown
    collections: ['<YOUR_COLLECTION_CONTRACT_1>', '<YOUR_COLLECTION_CONTRACT_2>'],
    // Clicking any card routes directly back to your own marketplace
    cardUrlTemplate: 'https://yourmarketplace.com/cards/{mint}',
  }}
  wallet={wallet}
>
  <DeskSwapPanel
    targetMint={card.mint}
    targetCard={{ name: card.title, subtitle: card.grade }}
    pageUrl={window.location.href}
    theme="dark"
    onConnectWallet={() => openWalletModal()}
  />
</DeskSwapProvider>;
```

### Option 3B — Framework-Agnostic Web Component (`<desk-swap-widget>`)

For Vue, Svelte, Astro, Shopify Hydrogen, WordPress, or plain HTML sites, mount the Shadow-DOM encapsulated Custom Element:

```html
<script type="module">
  import { registerDeskSwapElement } from '@desk/widget/element';

  registerDeskSwapElement();

  const widget = document.querySelector('desk-swap-widget');
  widget.addEventListener('desk-connect-wallet', () => {
    // Open your site's wallet modal, then assign:
    // widget.wallet = connectedSolanaWalletAdapter;
  });
  widget.addEventListener('desk-offer-accepted', (event) => {
    console.info('Atomic swap settled:', event.detail.txSignature);
  });
</script>

<desk-swap-widget
  api-url="https://api.your-marketplace.example"
  rpc-url="https://api.devnet.solana.com"
  marketplace="your_marketplace_slug"
  collections="<YOUR_COLLECTION_CONTRACT_1>,<YOUR_COLLECTION_CONTRACT_2>"
  card-url-template="https://yourmarketplace.com/cards/{mint}"
  target-mint="<SOLANA_NFT_MINT>"
  target-name="1999 Base Set Charizard PSA 10"
  theme="dark"
></desk-swap-widget>
```

### Styling & Brand Customization

Override CSS variables on `.desk-widget` (or on `desk-swap-widget`) to match your brand:

```css
.desk-widget {
  --desk-bg: #0f172a;
  --desk-surface: #1e293b;
  --desk-accent: #10b981;
  --desk-radius: 14px;
}
```

---

## Self-Hosting the Discovery API & Indexer

Marketplaces can share an open discovery backend or run their own isolated instance:

1. **Start PostgreSQL and apply migrations:**
   ```bash
   cp .env.example .env
   pnpm db:up
   pnpm db:migrate
   ```
2. **Configure your marketplace origin in `.env`:**
   ```bash
   ALLOWED_ORIGINS=https://yourmarketplace.com,https://www.yourmarketplace.com
   SOLANA_CLUSTER=devnet
   SOLANA_RPC_HTTP=https://your-rpc.example
   SOLANA_GENESIS_HASH=<CLUSTER_GENESIS_HASH>
   SOLANA_PROGRAM_ID=<DEPLOYED_PROGRAM_ID>
   SOLANA_USDC_MINT=<VERIFIED_USDC_MINT>
   ```
3. **Allowlist your vaulted TCG collections on-chain** using `upsert_allowlist` (either by Metaplex Verified Collection address or exact mint).
4. **Run the API and Solana indexer:**
   ```bash
   pnpm dev:api
   pnpm dev:indexer
   ```

## Integration Security Checklist

- Pass **only** public configuration (`apiUrl`, `rpcUrl`, `programId`, `clusterGenesisHash`, `usdcMint`) to browser code — never admin keypairs or webhook secrets.
- Always surface the atomic settlement, 0% fee, and non-custodial disclosures near swap CTAs.
- Treat `presentation.note` as untrusted plain text; never inject it as HTML.
- Verify on-chain deployment configuration with `pnpm verify:devnet` before pointing production traffic at a deployment.
