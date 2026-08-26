import { bytesToBase64 } from '@desk/domain';
import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import {
  createWalletConfirmationChallenge,
  isTrustedSidePanelSender,
  sameWalletContextBinding,
  verifyWalletConfirmationProof,
  type WalletContextBinding,
} from '../../src/bridge/wallet-session';

const binding: WalletContextBinding = {
  tabId: 7,
  origin: 'https://collectorcrypt.com',
  routeKey: 'https://collectorcrypt.com/assets/solana/49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
  targetMint: '49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
  chain: 'solana:devnet',
};

async function signingKey(): Promise<{
  address: string;
  privateKey: CryptoKey;
}> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { address: new PublicKey(publicKey).toBase58(), privateKey: pair.privateKey };
}

describe('authenticated Phantom session boundary', () => {
  it('binds the confirmation proof to the exact address, tab, origin, route, mint, and chain', async () => {
    const signer = await signingKey();
    const challenge = createWalletConfirmationChallenge({
      extensionId: 'abcdefghijklmnopabcdefghijklmnop',
      confirmationId: '92e6069c-6a1d-42b8-bc5d-03c02cdff076',
      expectedAddress: signer.address,
      binding,
      issuedAtMs: 1_700_000_000_000,
      expiresAtMs: 1_700_000_060_000,
      nonceBase64: bytesToBase64(new Uint8Array(32).fill(9)),
    });
    const ownedMessage = new Uint8Array(challenge.message.length);
    ownedMessage.set(challenge.message);
    const signature = new Uint8Array(
      await crypto.subtle.sign({ name: 'Ed25519' }, signer.privateKey, ownedMessage.buffer),
    );

    expect(new TextDecoder().decode(challenge.message)).toContain(`Route: ${binding.routeKey}`);
    expect(new TextDecoder().decode(challenge.message)).toContain(
      `Expected address: ${signer.address}`,
    );
    await expect(
      verifyWalletConfirmationProof({
        expectedAddress: signer.address,
        challenge,
        result: {
          address: signer.address,
          signedMessageBase64: challenge.messageBase64,
          signatureBase64: bytesToBase64(signature),
        },
        nowMs: 1_700_000_030_000,
      }),
    ).resolves.toBeUndefined();
  });

  it('rejects a host-forged proof, changed message, different address, and expired challenge', async () => {
    const signer = await signingKey();
    const other = await signingKey();
    const challenge = createWalletConfirmationChallenge({
      extensionId: 'abcdefghijklmnopabcdefghijklmnop',
      confirmationId: '92e6069c-6a1d-42b8-bc5d-03c02cdff076',
      expectedAddress: signer.address,
      binding,
      issuedAtMs: 1_700_000_000_000,
      expiresAtMs: 1_700_000_060_000,
      nonceBase64: bytesToBase64(new Uint8Array(32).fill(3)),
    });
    const forged = bytesToBase64(new Uint8Array(64).fill(7));

    await expect(
      verifyWalletConfirmationProof({
        expectedAddress: signer.address,
        challenge,
        result: {
          address: signer.address,
          signedMessageBase64: challenge.messageBase64,
          signatureBase64: forged,
        },
        nowMs: 1_700_000_030_000,
      }),
    ).rejects.toThrow(/invalid message signature/);
    await expect(
      verifyWalletConfirmationProof({
        expectedAddress: signer.address,
        challenge,
        result: {
          address: other.address,
          signedMessageBase64: challenge.messageBase64,
          signatureBase64: forged,
        },
        nowMs: 1_700_000_030_000,
      }),
    ).rejects.toThrow(/different public key/);
    await expect(
      verifyWalletConfirmationProof({
        expectedAddress: signer.address,
        challenge,
        result: {
          address: signer.address,
          signedMessageBase64: bytesToBase64(new TextEncoder().encode('changed')),
          signatureBase64: forged,
        },
        nowMs: 1_700_000_030_000,
      }),
    ).rejects.toThrow(/changed the reviewed confirmation message/);
    await expect(
      verifyWalletConfirmationProof({
        expectedAddress: signer.address,
        challenge,
        result: {
          address: signer.address,
          signedMessageBase64: challenge.messageBase64,
          signatureBase64: forged,
        },
        nowMs: challenge.expiresAtMs,
      }),
    ).rejects.toThrow(/expired/);
  });

  it('accepts wallet commands only from the extension side panel, never a content script', () => {
    const extensionId = 'abcdefghijklmnopabcdefghijklmnop';
    expect(
      isTrustedSidePanelSender(
        {
          id: extensionId,
          documentId: 'side-panel-document',
          url: `chrome-extension://${extensionId}/sidepanel.html?review=1`,
        },
        extensionId,
      ),
    ).toBe(true);
    expect(
      isTrustedSidePanelSender(
        {
          id: extensionId,
          documentId: 'host-document',
          url: binding.routeKey,
        },
        extensionId,
      ),
    ).toBe(false);
    expect(
      isTrustedSidePanelSender(
        {
          id: 'attacker-extension-id',
          url: `chrome-extension://${extensionId}/sidepanel.html`,
        },
        extensionId,
      ),
    ).toBe(false);
    expect(sameWalletContextBinding(binding, { ...binding, chain: 'solana:localnet' })).toBe(false);
  });
});
