import { bytesToBase64 } from '@desk/domain';
import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import {
  createWalletConfirmationChallenge,
  isTrustedSidePanelSender,
  sameWalletContextBinding,
  sidePanelInstanceKey,
  verifyWalletConfirmationProof,
  walletConfirmationChallengeFromTranscript,
  type WalletConfirmationChallenge,
  type WalletContextBinding,
} from '../../src/bridge/wallet-session';

const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
const CONFIRMATION_ID = '92e6069c-6a1d-42b8-bc5d-03c02cdff076';
const SIGNER_ORIGIN = 'https://signer.deskswap.example';
const ISSUED_AT_MS = 1_700_000_000_000;
const EXPIRES_AT_MS = ISSUED_AT_MS + 60_000;
const SESSION_EXPIRES_AT_MS = ISSUED_AT_MS + 15 * 60_000;
const NONCE_BASE64 = 'CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk=';

const binding: WalletContextBinding = {
  tabId: 7,
  origin: 'https://collectorcrypt.com',
  routeKey: 'https://collectorcrypt.com/assets/solana/49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
  targetMint: '49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
  chain: 'solana:devnet',
};

const authenticatedDocument = {
  documentId: 'marketplace-document',
  documentEpoch: 'marketplace-document',
} as const;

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

function challengeFor(
  expectedAddress: string,
  overrides: Partial<Parameters<typeof createWalletConfirmationChallenge>[0]> = {},
): WalletConfirmationChallenge {
  return createWalletConfirmationChallenge({
    extensionId: EXTENSION_ID,
    confirmationId: CONFIRMATION_ID,
    expectedAddress,
    signerOrigin: SIGNER_ORIGIN,
    binding,
    authenticatedDocument,
    sidePanelDocumentId: 'side-panel-document',
    issuedAtMs: ISSUED_AT_MS,
    expiresAtMs: EXPIRES_AT_MS,
    sessionExpiresAtMs: SESSION_EXPIRES_AT_MS,
    nonceBase64: NONCE_BASE64,
    ...overrides,
  });
}

async function signChallenge(
  signer: Awaited<ReturnType<typeof signingKey>>,
  challenge: WalletConfirmationChallenge,
): Promise<{ address: string; signedMessageBase64: string; signatureBase64: string }> {
  const ownedMessage = new Uint8Array(challenge.message.length);
  ownedMessage.set(challenge.message);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'Ed25519' }, signer.privateKey, ownedMessage.buffer),
  );
  return {
    address: signer.address,
    signedMessageBase64: challenge.messageBase64,
    signatureBase64: bytesToBase64(signature),
  };
}

describe('authenticated wallet confirmation challenge', () => {
  it('emits one golden fixed-order transcript and reconstructs the exact bytes', () => {
    const challenge = challengeFor(binding.targetMint);
    const expected =
      '{"protocol":"desk-wallet-session","version":1,"action":"authenticate","extensionId":"abcdefghijklmnopabcdefghijklmnop","confirmationId":"92e6069c-6a1d-42b8-bc5d-03c02cdff076","expectedAddress":"49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197","signerOrigin":"https://signer.deskswap.example","binding":{"tabId":7,"origin":"https://collectorcrypt.com","routeKey":"https://collectorcrypt.com/assets/solana/49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197","targetMint":"49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197","chain":"solana:devnet"},"authenticatedDocument":{"documentId":"marketplace-document","documentEpoch":"marketplace-document"},"sidePanelDocumentId":"side-panel-document","issuedAtMs":1700000000000,"expiresAtMs":1700000060000,"sessionExpiresAtMs":1700000900000,"nonceBase64":"CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk="}';

    expect(new TextDecoder().decode(challenge.message)).toBe(expected);
    expect(challenge.messageBase64).toBe(bytesToBase64(new TextEncoder().encode(expected)));
    expect(challenge.sessionExpiresAtMs).toBe(SESSION_EXPIRES_AT_MS);
    expect(walletConfirmationChallengeFromTranscript(challenge.transcript).message).toEqual(
      challenge.message,
    );
  });

  it('verifies Ed25519 ownership from reconstructed bytes and ignores poisoned cached bytes', async () => {
    const signer = await signingKey();
    const challenge = challengeFor(signer.address);
    const result = await signChallenge(signer, challenge);
    const poisonedCache: WalletConfirmationChallenge = {
      ...challenge,
      message: new TextEncoder().encode('attacker-controlled cached message'),
      messageBase64: bytesToBase64(new TextEncoder().encode('attacker-controlled cache')),
      issuedAtMs: 0,
      expiresAtMs: Number.MAX_SAFE_INTEGER,
      sessionExpiresAtMs: Number.MAX_SAFE_INTEGER,
    };

    await expect(
      verifyWalletConfirmationProof({
        expectedAddress: signer.address,
        challenge: poisonedCache,
        result,
        nowMs: ISSUED_AT_MS + 30_000,
      }),
    ).resolves.toBeUndefined();
  });

  it('rejects a forged proof, changed signed bytes, another address, and invalid verification time', async () => {
    const signer = await signingKey();
    const other = await signingKey();
    const challenge = challengeFor(signer.address);
    const result = await signChallenge(signer, challenge);
    const forged = bytesToBase64(new Uint8Array(64).fill(7));

    await expect(
      verifyWalletConfirmationProof({
        expectedAddress: signer.address,
        challenge,
        result: { ...result, signatureBase64: forged },
        nowMs: ISSUED_AT_MS + 30_000,
      }),
    ).rejects.toThrow(/invalid message signature/u);
    await expect(
      verifyWalletConfirmationProof({
        expectedAddress: signer.address,
        challenge,
        result: {
          ...result,
          signedMessageBase64: bytesToBase64(new TextEncoder().encode('changed')),
        },
        nowMs: ISSUED_AT_MS + 30_000,
      }),
    ).rejects.toThrow(/changed the reviewed confirmation message/u);
    await expect(
      verifyWalletConfirmationProof({
        expectedAddress: signer.address,
        challenge,
        result: { ...result, address: other.address },
        nowMs: ISSUED_AT_MS + 30_000,
      }),
    ).rejects.toThrow(/different public key/u);
    for (const nowMs of [ISSUED_AT_MS - 1, EXPIRES_AT_MS]) {
      await expect(
        verifyWalletConfirmationProof({
          expectedAddress: signer.address,
          challenge,
          result,
          nowMs,
        }),
      ).rejects.toThrow(/validity window/u);
    }
    await expect(
      verifyWalletConfirmationProof({
        expectedAddress: signer.address,
        challenge,
        result,
        nowMs: Number.NaN,
      }),
    ).rejects.toThrow();
  });

  it('binds the signature to every authority-bearing transcript field', async () => {
    const signer = await signingKey();
    const other = await signingKey();
    const challenge = challengeFor(signer.address);
    const result = await signChallenge(signer, challenge);
    const transcript = challenge.transcript;
    const mutations: unknown[] = [
      { ...transcript, extensionId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
      { ...transcript, confirmationId: 'a8c4a68d-5448-49d7-afbe-20be65c9874d' },
      { ...transcript, expectedAddress: other.address },
      { ...transcript, signerOrigin: 'https://other-signer.deskswap.example' },
      { ...transcript, binding: { ...transcript.binding, tabId: 8 } },
      {
        ...transcript,
        binding: {
          ...transcript.binding,
          origin: 'https://phygitals.com',
          routeKey: 'https://phygitals.com/assets/changed',
        },
      },
      {
        ...transcript,
        binding: { ...transcript.binding, routeKey: `${transcript.binding.routeKey}?changed=1` },
      },
      { ...transcript, binding: { ...transcript.binding, targetMint: other.address } },
      { ...transcript, binding: { ...transcript.binding, chain: 'solana:localnet' } },
      {
        ...transcript,
        authenticatedDocument: { documentId: 'new-document', documentEpoch: 'new-document' },
      },
      { ...transcript, sidePanelDocumentId: 'another-side-panel-document' },
      { ...transcript, issuedAtMs: transcript.issuedAtMs + 1 },
      { ...transcript, expiresAtMs: transcript.expiresAtMs - 1 },
      { ...transcript, sessionExpiresAtMs: transcript.sessionExpiresAtMs - 1 },
      { ...transcript, nonceBase64: bytesToBase64(new Uint8Array(32).fill(8)) },
    ];

    for (const raw of mutations) {
      const changed = walletConfirmationChallengeFromTranscript(raw);
      await expect(
        verifyWalletConfirmationProof({
          expectedAddress: signer.address,
          challenge: changed,
          result,
          nowMs: ISSUED_AT_MS + 30_000,
        }),
      ).rejects.toThrow();
    }
  });

  it('rejects noncanonical or untrusted origins, routes, identifiers, nonces, and documents', () => {
    const transcript = challengeFor(binding.targetMint).transcript;
    const invalidBindings: unknown[] = [
      { ...binding, origin: 'http://collectorcrypt.com', routeKey: 'http://collectorcrypt.com/a' },
      { ...binding, origin: 'https://attacker.example', routeKey: 'https://attacker.example/a' },
      { ...binding, routeKey: 'https://collectorcrypt.com/a#fragment' },
      { ...binding, routeKey: 'https://collectorcrypt.com:443/a' },
      { ...binding, routeKey: 'https://user@collectorcrypt.com/a' },
      { ...binding, routeKey: 'https://phygitals.com/a' },
    ];
    for (const invalidBinding of invalidBindings) {
      expect(() =>
        walletConfirmationChallengeFromTranscript({
          ...transcript,
          binding: invalidBinding,
        }),
      ).toThrow();
    }

    for (const raw of [
      { ...transcript, extensionId: `${EXTENSION_ID}\nInjected: true` },
      { ...transcript, confirmationId: 'not-a-uuid' },
      { ...transcript, signerOrigin: 'http://signer.deskswap.example' },
      { ...transcript, signerOrigin: binding.origin },
      { ...transcript, nonceBase64: bytesToBase64(new Uint8Array(31)) },
      { ...transcript, nonceBase64: 'AB==' },
      {
        ...transcript,
        authenticatedDocument: { documentId: 'one', documentEpoch: 'two' },
      },
      { ...transcript, sidePanelDocumentId: '' },
      { ...transcript, unknown: true },
    ]) {
      expect(() => walletConfirmationChallengeFromTranscript(raw)).toThrow();
    }

    expect(
      createWalletConfirmationChallenge({
        ...challengeFor(binding.targetMint).transcript,
        signerOrigin: 'http://127.0.0.1:4173',
      }),
    ).toBeDefined();
  });

  it('enforces inclusive challenge and session TTL caps with safe nonnegative timestamps', () => {
    const address = binding.targetMint;
    expect(challengeFor(address)).toBeDefined();
    for (const overrides of [
      { issuedAtMs: -1 },
      { issuedAtMs: Number.MAX_SAFE_INTEGER + 1 },
      { expiresAtMs: ISSUED_AT_MS },
      { expiresAtMs: ISSUED_AT_MS + 60_001 },
      { sessionExpiresAtMs: EXPIRES_AT_MS - 1 },
      { sessionExpiresAtMs: ISSUED_AT_MS + 15 * 60_000 + 1 },
    ]) {
      expect(() => challengeFor(address, overrides)).toThrow();
    }
  });
});

describe('trusted side-panel identity', () => {
  it('accepts only the extension side panel and requires its nonempty Chrome document ID', () => {
    const sender = {
      id: EXTENSION_ID,
      documentId: 'side-panel-document',
      url: `chrome-extension://${EXTENSION_ID}/sidepanel.html?review=1`,
    };
    expect(isTrustedSidePanelSender(sender, EXTENSION_ID)).toBe(true);
    expect(sidePanelInstanceKey(sender, EXTENSION_ID)).toBe('side-panel-document');
    expect(sidePanelInstanceKey({ ...sender, documentId: '' }, EXTENSION_ID)).toBeNull();
    expect(sidePanelInstanceKey({ id: EXTENSION_ID, url: sender.url }, EXTENSION_ID)).toBeNull();
    expect(
      sidePanelInstanceKey(
        { id: 'attacker-extension-id', documentId: 'document', url: sender.url },
        EXTENSION_ID,
      ),
    ).toBeNull();
    expect(
      isTrustedSidePanelSender(
        { id: EXTENSION_ID, documentId: 'host-document', url: binding.routeKey },
        EXTENSION_ID,
      ),
    ).toBe(false);
    expect(sameWalletContextBinding(binding, { ...binding, chain: 'solana:localnet' })).toBe(false);
  });
});
