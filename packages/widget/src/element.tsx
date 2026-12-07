import {
  createDeskSwapClient,
  type DeskProtocolConfig,
  type DeskSwapClient,
  type DeskWalletAdapter,
} from '@desk/sdk';
import { createRoot, type Root } from 'react-dom/client';

import { DeskSwapProvider } from './context.js';
import { DeskSwapPanel, type DeskWidgetTab, type MarketplaceCardInfo } from './DeskSwapPanel.js';

const OBSERVED_ATTRIBUTES = [
  'api-url',
  'rpc-url',
  'cluster',
  'cluster-genesis-hash',
  'program-id',
  'usdc-mint',
  'collections',
  'card-url-template',
  'target-mint',
  'target-name',
  'target-subtitle',
  'marketplace',
  'theme',
  'default-tab',
] as const;

/**
 * Framework-agnostic Shadow-DOM Web Component (`<desk-swap-widget>`).
 *
 * Allows any TCG marketplace (Next.js, Vue, Svelte, Shopify, WordPress, plain HTML)
 * to embed Desk Swap on a card detail page with one HTML tag.
 */
export class DeskSwapElement extends HTMLElement {
  public static readonly observedAttributes = [...OBSERVED_ATTRIBUTES];

  #shadowRoot: ShadowRoot;
  #mountNode: HTMLDivElement;
  #reactRoot: Root | null = null;
  #wallet: DeskWalletAdapter | null = null;
  #client: DeskSwapClient | null = null;
  #userInventory: readonly MarketplaceCardInfo[] | undefined = undefined;

  public constructor() {
    super();
    this.#shadowRoot = this.attachShadow({ mode: 'open' });
    this.#mountNode = document.createElement('div');
    this.#shadowRoot.appendChild(this.#mountNode);
  }

  public get wallet(): DeskWalletAdapter | null {
    return this.#wallet;
  }

  public set wallet(value: DeskWalletAdapter | null) {
    this.#wallet = value;
    this.#render();
  }

  public get client(): DeskSwapClient | null {
    return this.#client;
  }

  public set client(value: DeskSwapClient | null) {
    this.#client = value;
    this.#render();
  }

  public get userInventory(): readonly MarketplaceCardInfo[] | undefined {
    return this.#userInventory;
  }

  public set userInventory(value: readonly MarketplaceCardInfo[] | undefined) {
    this.#userInventory = value;
    this.#render();
  }

  public connectedCallback(): void {
    if (this.#reactRoot === null) {
      this.#reactRoot = createRoot(this.#mountNode);
    }
    this.#render();
  }

  public disconnectedCallback(): void {
    this.#reactRoot?.unmount();
    this.#reactRoot = null;
  }

  public attributeChangedCallback(): void {
    this.#render();
  }

  #parseCollectionsAttribute(): readonly string[] | undefined {
    const raw = this.getAttribute('collections');
    if (!raw) return undefined;
    const list = raw
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    return list.length > 0 ? list : undefined;
  }

  #buildClientFromAttributes(): DeskSwapClient {
    const apiUrl = this.getAttribute('api-url') ?? undefined;
    const rpcUrl = this.getAttribute('rpc-url') ?? undefined;
    const marketplace = this.getAttribute('marketplace') ?? undefined;
    const collections = this.#parseCollectionsAttribute();
    const cardUrlTemplate = this.getAttribute('card-url-template') ?? undefined;
    const cluster = this.getAttribute('cluster');
    const clusterGenesisHash = this.getAttribute('cluster-genesis-hash');
    const programId = this.getAttribute('program-id');
    const usdcMint = this.getAttribute('usdc-mint');

    const protocol: DeskProtocolConfig | undefined =
      (cluster === 'localnet' || cluster === 'devnet') &&
      clusterGenesisHash &&
      programId &&
      usdcMint
        ? { cluster, clusterGenesisHash, programId, usdcMint }
        : undefined;

    return createDeskSwapClient({
      ...(apiUrl !== undefined ? { apiUrl } : {}),
      ...(rpcUrl !== undefined ? { rpcUrl } : {}),
      ...(marketplace !== undefined ? { marketplace } : {}),
      ...(collections !== undefined ? { collections } : {}),
      ...(cardUrlTemplate !== undefined ? { cardUrlTemplate } : {}),
      ...(protocol !== undefined ? { protocol } : {}),
      wallet: this.#wallet,
    });
  }

  #render(): void {
    if (this.#reactRoot === null) return;
    const targetMint = this.getAttribute('target-mint') ?? '';
    if (!targetMint) {
      this.#reactRoot.render(null);
      return;
    }

    const theme = this.getAttribute('theme') === 'dark' ? 'dark' : 'light';
    const rawTab = this.getAttribute('default-tab');
    const defaultTab: DeskWidgetTab =
      rawTab === 'compose' || rawTab === 'inbox' ? rawTab : 'offers';
    const targetName = this.getAttribute('target-name') ?? undefined;
    const targetSubtitle = this.getAttribute('target-subtitle') ?? undefined;
    const client = this.#client ?? this.#buildClientFromAttributes();

    const dispatch = (name: string, detail?: unknown) => {
      this.dispatchEvent(
        new CustomEvent(name, {
          detail,
          bubbles: true,
          composed: true,
        }),
      );
    };

    const collections = this.#parseCollectionsAttribute();
    const cardUrlTemplate = this.getAttribute('card-url-template') ?? undefined;

    this.#reactRoot.render(
      <DeskSwapProvider client={client} wallet={this.#wallet}>
        <DeskSwapPanel
          targetMint={targetMint}
          targetCard={{
            ...(targetName !== undefined ? { name: targetName } : {}),
            ...(targetSubtitle !== undefined ? { subtitle: targetSubtitle } : {}),
          }}
          {...(collections === undefined ? {} : { collections })}
          {...(cardUrlTemplate === undefined ? {} : { cardUrlTemplate })}
          {...(this.#userInventory === undefined ? {} : { userInventory: this.#userInventory })}
          theme={theme}
          defaultTab={defaultTab}
          styleRoot={this.#shadowRoot}
          onCardClick={(mint, url) => dispatch('desk-card-click', { mint, url })}
          onConnectWallet={() => dispatch('desk-connect-wallet')}
          onOfferCreated={(result) => dispatch('desk-offer-created', result)}
          onOfferAccepted={(result) => dispatch('desk-offer-accepted', result)}
          onOfferCancelled={(result) => dispatch('desk-offer-cancelled', result)}
        />
      </DeskSwapProvider>,
    );
  }
}

export function registerDeskSwapElement(tagName = 'desk-swap-widget'): void {
  if (typeof customElements === 'undefined') return;
  if (!customElements.get(tagName)) {
    customElements.define(tagName, DeskSwapElement);
  }
}
