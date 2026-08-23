import { getWallets } from '@wallet-standard/app';
import { Transaction, VersionedTransaction } from '@solana/web3.js';

import {
  BridgeRequestSchema,
  parseMethodPayload,
  type BridgeRequest,
  type BridgeResponse,
} from '../src/bridge/messages';
import { assertWalletPreservedTransaction } from '../src/bridge/transaction-integrity';

type WalletAccountLike = {
  address: string;
  publicKey: Uint8Array;
  chains: readonly string[];
  features: readonly string[];
};

type StandardWalletLike = {
  name: string;
  icon?: string;
  accounts: readonly WalletAccountLike[];
  features: Record<string, unknown>;
};

type LegacyProvider = {
  publicKey?: { toString(): string } | null;
  isConnected?: boolean;
  connect(options?: { onlyIfTrusted?: boolean }): Promise<unknown>;
  signMessage?(message: Uint8Array, display?: string): Promise<unknown>;
  signTransaction?(transaction: Transaction | VersionedTransaction): Promise<unknown>;
  signAllTransactions?(transactions: Array<Transaction | VersionedTransaction>): Promise<unknown>;
};

type Installer = (channelId: string, expectedOrigin: string) => void;
type BridgeState = { stop(): void };

declare global {
  interface Window {
    __deskInstallWalletBridgeV1?: Installer;
    __deskWalletBridgeStateV1?: BridgeState;
    phantom?: { solana?: LegacyProvider };
    solflare?: LegacyProvider;
    solana?: LegacyProvider & { isPhantom?: boolean; isSolflare?: boolean };
  }
}

const INSTALLER_KEY = '__deskInstallWalletBridgeV1';
const STATE_KEY = '__deskWalletBridgeStateV1';

function toBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

function legacyProviders(): Map<string, { name: string; provider: LegacyProvider }> {
  const providers = new Map<string, { name: string; provider: LegacyProvider }>();
  if (window.phantom?.solana) {
    providers.set('legacy:phantom', { name: 'Phantom', provider: window.phantom.solana });
  }
  if (window.solflare) {
    providers.set('legacy:solflare', { name: 'Solflare', provider: window.solflare });
  }
  if (window.solana?.isPhantom && !providers.has('legacy:phantom')) {
    providers.set('legacy:phantom', { name: 'Phantom', provider: window.solana });
  }
  if (window.solana?.isSolflare && !providers.has('legacy:solflare')) {
    providers.set('legacy:solflare', { name: 'Solflare', provider: window.solana });
  }
  return providers;
}

function standardWallets(): Map<string, StandardWalletLike> {
  const wallets = getWallets().get() as readonly unknown[];
  return new Map(
    wallets.map((wallet) => {
      const candidate = wallet as StandardWalletLike;
      return [`standard:${candidate.name}`, candidate] as const;
    }),
  );
}

function discoverWallets() {
  const standard = [...standardWallets()].map(([id, wallet]) => ({
    id,
    name: wallet.name,
    kind: 'wallet_standard' as const,
    icon: typeof wallet.icon === 'string' ? wallet.icon : undefined,
    accounts: wallet.accounts.map((account) => account.address),
    features: Object.keys(wallet.features).filter((feature) =>
      ['standard:connect', 'solana:signMessage', 'solana:signTransaction'].includes(feature),
    ),
  }));
  const legacy = [...legacyProviders()].map(([id, wallet]) => ({
    id,
    name: wallet.name,
    kind: 'legacy_injected' as const,
    accounts: wallet.provider.publicKey ? [wallet.provider.publicKey.toString()] : [],
    features: [
      'standard:connect',
      ...(wallet.provider.signMessage ? ['solana:signMessage'] : []),
      ...(wallet.provider.signTransaction ? ['solana:signTransaction'] : []),
    ],
  }));
  return { wallets: [...standard, ...legacy] };
}

function standardAccount(wallet: StandardWalletLike, address: string): WalletAccountLike {
  const account = wallet.accounts.find((candidate) => candidate.address === address);
  if (!account) throw new Error('Requested wallet account is not connected');
  return account;
}

async function connect(payload: unknown) {
  const { walletId } = payload as { walletId: string };
  const standard = standardWallets().get(walletId);
  if (standard) {
    const feature = standard.features['standard:connect'] as
      | { connect(input?: { silent?: boolean }): Promise<{ accounts: WalletAccountLike[] }> }
      | undefined;
    if (!feature) throw new Error('Wallet does not support connect');
    const output = await feature.connect({ silent: false });
    return { walletId, accounts: output.accounts.map((account) => account.address) };
  }

  const legacy = legacyProviders().get(walletId);
  if (!legacy) throw new Error('Wallet is no longer available');
  await legacy.provider.connect({ onlyIfTrusted: false });
  const address = legacy.provider.publicKey?.toString();
  if (!address) throw new Error('Wallet connected without an account');
  return { walletId, accounts: [address] };
}

async function signMessage(payload: unknown) {
  const { walletId, address, messageBase64 } = payload as {
    walletId: string;
    address: string;
    messageBase64: string;
  };
  const message = toBytes(messageBase64);
  const standard = standardWallets().get(walletId);
  if (standard) {
    const account = standardAccount(standard, address);
    const feature = standard.features['solana:signMessage'] as
      | {
          signMessage(
            ...inputs: Array<{ account: WalletAccountLike; message: Uint8Array }>
          ): Promise<Array<{ signedMessage: Uint8Array; signature: Uint8Array }>>;
        }
      | undefined;
    if (!feature || !account.features.includes('solana:signMessage')) {
      throw new Error('Wallet does not support signMessage');
    }
    const [output] = await feature.signMessage({ account, message });
    if (!output || !sameBytes(output.signedMessage, message)) {
      throw new Error('Wallet returned a signature for different message bytes');
    }
    if (output.signature.length !== 64) {
      throw new Error('Wallet returned an invalid Ed25519 signature length');
    }
    return { address, signatureBase64: toBase64(output.signature) };
  }

  const legacy = legacyProviders().get(walletId);
  if (!legacy?.provider.signMessage) throw new Error('Wallet does not support signMessage');
  if (legacy.provider.publicKey?.toString() !== address) {
    throw new Error('Connected wallet account changed');
  }
  const output = (await legacy.provider.signMessage(message, 'utf8')) as
    | Uint8Array
    | { signature: Uint8Array; publicKey?: { toString(): string } };
  const signature = output instanceof Uint8Array ? output : output.signature;
  if (!(signature instanceof Uint8Array) || signature.length !== 64) {
    throw new Error('Wallet returned an invalid Ed25519 signature');
  }
  return { address, signatureBase64: toBase64(signature) };
}

function deserializeTransaction(
  transactionBase64: string,
  transactionKind: 'legacy' | 'versioned',
): Transaction | VersionedTransaction {
  const serialized = toBytes(transactionBase64);
  return transactionKind === 'versioned'
    ? VersionedTransaction.deserialize(serialized)
    : Transaction.from(serialized);
}

function serializeSignedTransaction(transaction: unknown): Uint8Array {
  if (transaction instanceof VersionedTransaction) return transaction.serialize();
  if (transaction instanceof Transaction) {
    return transaction.serialize({ requireAllSignatures: false, verifySignatures: false });
  }
  throw new Error('Wallet returned an invalid signed transaction');
}

async function signTransaction(payload: unknown) {
  const { walletId, address, transactionBase64, transactionKind, chain } = payload as {
    walletId: string;
    address: string;
    transactionBase64: string;
    transactionKind: 'legacy' | 'versioned';
    chain: string;
  };
  const serialized = toBytes(transactionBase64);
  const standard = standardWallets().get(walletId);
  if (standard) {
    const account = standardAccount(standard, address);
    const feature = standard.features['solana:signTransaction'] as
      | {
          signTransaction(
            ...inputs: Array<{
              account: WalletAccountLike;
              transaction: Uint8Array;
              chain: string;
            }>
          ): Promise<Array<{ signedTransaction: Uint8Array }>>;
        }
      | undefined;
    if (!feature || !account.features.includes('solana:signTransaction')) {
      throw new Error('Wallet does not support signTransaction');
    }
    const [output] = await feature.signTransaction({ account, transaction: serialized, chain });
    if (!output) throw new Error('Wallet returned no signed transaction');
    assertWalletPreservedTransaction({
      unsignedTransaction: serialized,
      signedTransaction: output.signedTransaction,
      kind: transactionKind,
      expectedSigner: address,
    });
    return { address, signedTransactionBase64: toBase64(output.signedTransaction) };
  }

  const legacy = legacyProviders().get(walletId);
  if (!legacy?.provider.signTransaction) {
    throw new Error('Wallet does not support signTransaction');
  }
  if (legacy.provider.publicKey?.toString() !== address) {
    throw new Error('Connected wallet account changed');
  }
  const signed = await legacy.provider.signTransaction(
    deserializeTransaction(transactionBase64, transactionKind),
  );
  const signedBytes = serializeSignedTransaction(signed);
  assertWalletPreservedTransaction({
    unsignedTransaction: serialized,
    signedTransaction: signedBytes,
    kind: transactionKind,
    expectedSigner: address,
  });
  return { address, signedTransactionBase64: toBase64(signedBytes) };
}

async function signAllTransactions(payload: unknown) {
  const { walletId, address, transactions, chain } = payload as {
    walletId: string;
    address: string;
    transactions: Array<{
      transactionBase64: string;
      transactionKind: 'legacy' | 'versioned';
    }>;
    chain: string;
  };
  const standard = standardWallets().get(walletId);
  if (standard) {
    const account = standardAccount(standard, address);
    const feature = standard.features['solana:signTransaction'] as
      | {
          signTransaction(
            ...inputs: Array<{
              account: WalletAccountLike;
              transaction: Uint8Array;
              chain: string;
            }>
          ): Promise<Array<{ signedTransaction: Uint8Array }>>;
        }
      | undefined;
    if (!feature || !account.features.includes('solana:signTransaction')) {
      throw new Error('Wallet does not support signAllTransactions');
    }
    const outputs = await feature.signTransaction(
      ...transactions.map((transaction) => ({
        account,
        transaction: toBytes(transaction.transactionBase64),
        chain,
      })),
    );
    if (outputs.length !== transactions.length) {
      throw new Error('Wallet returned the wrong transaction count');
    }
    outputs.forEach((output, index) => {
      const transaction = transactions[index]!;
      assertWalletPreservedTransaction({
        unsignedTransaction: toBytes(transaction.transactionBase64),
        signedTransaction: output.signedTransaction,
        kind: transaction.transactionKind,
        expectedSigner: address,
      });
    });
    return {
      address,
      signedTransactionsBase64: outputs.map((output) => toBase64(output.signedTransaction)),
    };
  }

  const legacy = legacyProviders().get(walletId);
  if (!legacy?.provider.signAllTransactions) {
    throw new Error('Wallet does not support signAllTransactions');
  }
  if (legacy.provider.publicKey?.toString() !== address) {
    throw new Error('Connected wallet account changed');
  }
  const signed = (await legacy.provider.signAllTransactions(
    transactions.map((transaction) =>
      deserializeTransaction(transaction.transactionBase64, transaction.transactionKind),
    ),
  )) as unknown[];
  if (!Array.isArray(signed) || signed.length !== transactions.length) {
    throw new Error('Wallet returned the wrong transaction count');
  }
  const signedBytes = signed.map(serializeSignedTransaction);
  signedBytes.forEach((bytes, index) => {
    const transaction = transactions[index]!;
    assertWalletPreservedTransaction({
      unsignedTransaction: toBytes(transaction.transactionBase64),
      signedTransaction: bytes,
      kind: transaction.transactionKind,
      expectedSigner: address,
    });
  });
  return {
    address,
    signedTransactionsBase64: signedBytes.map(toBase64),
  };
}

function normalizeError(error: unknown): { code: string; message: string; userCancelled: boolean } {
  const candidate = error as { code?: unknown; message?: unknown };
  const message =
    typeof candidate?.message === 'string'
      ? candidate.message.slice(0, 300)
      : 'Wallet request failed';
  const rawCode =
    typeof candidate?.code === 'string' || typeof candidate?.code === 'number'
      ? String(candidate.code)
      : 'WALLET_REQUEST_FAILED';
  const userCancelled = rawCode === '4001' || /reject|declin|cancel/i.test(message);
  return {
    code: userCancelled ? 'USER_CANCELLED' : rawCode.slice(0, 80),
    message: userCancelled ? 'The wallet request was cancelled.' : message,
    userCancelled,
  };
}

async function dispatch(request: BridgeRequest): Promise<unknown> {
  const payload = parseMethodPayload(request);
  switch (request.method) {
    case 'discoverWallets':
      return discoverWallets();
    case 'connect':
      return connect(payload);
    case 'signMessage':
      return signMessage(payload);
    case 'signTransaction':
      return signTransaction(payload);
    case 'signAllTransactions':
      return signAllTransactions(payload);
  }
}

const install: Installer = (channelId, expectedOrigin) => {
  window[STATE_KEY]?.stop();

  const listener = (event: MessageEvent<unknown>) => {
    if (event.source !== window || event.origin !== expectedOrigin) return;
    const parsed = BridgeRequestSchema.safeParse(event.data);
    if (!parsed.success || parsed.data.channelId !== channelId) return;

    const request = parsed.data;
    if (Date.now() >= request.expiresAtMs) {
      const expired: BridgeResponse = {
        protocol: 'desk-wallet-bridge',
        version: 1,
        channelId,
        requestId: request.requestId,
        method: request.method,
        ok: false,
        error: {
          code: 'REQUEST_EXPIRED',
          message: 'The wallet request expired before it was handled.',
          userCancelled: false,
        },
      };
      window.postMessage(expired, expectedOrigin);
      return;
    }

    void dispatch(request)
      .then((result) => {
        const response: BridgeResponse = {
          protocol: 'desk-wallet-bridge',
          version: 1,
          channelId,
          requestId: request.requestId,
          method: request.method,
          ok: true,
          result,
        };
        window.postMessage(response, expectedOrigin);
      })
      .catch((error: unknown) => {
        const response: BridgeResponse = {
          protocol: 'desk-wallet-bridge',
          version: 1,
          channelId,
          requestId: request.requestId,
          method: request.method,
          ok: false,
          error: normalizeError(error),
        };
        window.postMessage(response, expectedOrigin);
      });
  };

  window.addEventListener('message', listener);
  Object.defineProperty(window, STATE_KEY, {
    value: { stop: () => window.removeEventListener('message', listener) },
    configurable: true,
  });
};

export default defineUnlistedScript(() => {
  Object.defineProperty(window, INSTALLER_KEY, {
    value: install,
    configurable: true,
  });
});
