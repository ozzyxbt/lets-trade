import { create } from 'zustand';

type WalletSummary = { id: string; name: string; accounts: string[] };

type WalletState = {
  wallets: WalletSummary[];
  activeWalletId: string | null;
  activeAddress: string | null;
  setWallets(wallets: WalletSummary[]): void;
  connect(walletId: string, address: string): void;
  disconnect(): void;
};

export const useWalletStore = create<WalletState>((set) => ({
  wallets: [],
  activeWalletId: null,
  activeAddress: null,
  setWallets: (wallets) => set({ wallets }),
  connect: (activeWalletId, activeAddress) => set({ activeWalletId, activeAddress }),
  disconnect: () => set({ activeWalletId: null, activeAddress: null }),
}));
