# `@desk/widget`

Drop-in React components, headless hooks, and a Shadow-DOM `<desk-swap-widget>` Web Component for embedding Desk Swap into any TCG marketplace.

## Option A — Drop-in React Panel (5-minute integration)

```tsx
import { useWallet } from '@solana/wallet-adapter-react';
import { DeskSwapPanel, DeskSwapProvider } from '@desk/widget';

export function CardSwapSection({ mint, cardName }: { mint: string; cardName: string }) {
  const wallet = useWallet();

  return (
    <DeskSwapProvider
      options={{
        apiUrl: 'https://api.your-marketplace.example',
        rpcUrl: 'https://api.devnet.solana.com',
        marketplace: 'your_tcg_marketplace',
      }}
      wallet={wallet}
    >
      <DeskSwapPanel
        targetMint={mint}
        targetCard={{ name: cardName }}
        theme="dark"
        onConnectWallet={() => openYourWalletModal()}
      />
    </DeskSwapProvider>
  );
}
```

## Option B — Headless React Hooks (100% custom marketplace UI)

```tsx
import { useAssetOffers, useDeskSwapActions } from '@desk/widget';

export function CustomOffersList({ mint }: { mint: string }) {
  const { data, loading } = useAssetOffers(mint);
  const { acceptOffer, busy } = useDeskSwapActions();

  if (loading) return <p>Loading offers…</p>;
  return (
    <ul>
      {data?.items.map((offer) => (
        <li key={offer.offerHash}>
          {offer.offerHash.slice(0, 8)}
          <button disabled={busy} onClick={() => acceptOffer(offer.offerHash)}>
            Accept Swap
          </button>
        </li>
      ))}
    </ul>
  );
}
```

## Option C — Shadow-DOM Web Component (Vue, Svelte, Shopify, plain HTML)

```html
<script type="module">
  import { registerDeskSwapElement } from '@desk/widget/element';
  registerDeskSwapElement();

  const el = document.querySelector('desk-swap-widget');
  el.addEventListener('desk-connect-wallet', () => openYourWalletModal());
  // Once connected, pass your Solana wallet adapter:
  // el.wallet = window.solana;
</script>

<desk-swap-widget
  api-url="https://api.your-marketplace.example"
  rpc-url="https://api.devnet.solana.com"
  marketplace="your_tcg_marketplace"
  target-mint="<TARGET_CARD_MINT>"
  target-name="Charizard Base Set PSA 10"
  theme="dark"
></desk-swap-widget>
```

## Customizing theme tokens

Override any `--desk-*` CSS custom property to match your marketplace brand:

```css
.desk-widget {
  --desk-accent: #10b981;
  --desk-radius: 16px;
}
```
