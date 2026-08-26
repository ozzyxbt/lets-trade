import { bytesToBase64 } from '@desk/domain';
import { PublicKey } from '@solana/web3.js';
import { describe, expect, it, vi } from 'vitest';

import { validateReviewedApiIntentSigningCommand } from '../../src/bridge/reviewed-message-signing';
import type { AuthenticatedDocumentBinding } from '../../src/bridge/authenticated-document';
import {
  ReviewedMessageSigningCoordinator,
  ReviewedMessageWorkflowStore,
  createReviewedMessageWorkflowRecord,
  reviewedMessageSigningId,
  type ReviewedMessageWorkflowStorage,
} from '../../src/transactions/reviewed-message-workflow';

const NOW_MS = 1_800_000_000_000;
const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58();
const DOCUMENT_A = {
  documentId: 'document-a',
  documentEpoch: 'document-a',
} as const;
const DOCUMENT_B = {
  documentId: 'document-b',
  documentEpoch: 'document-b',
} as const;

class MemoryStorage implements ReviewedMessageWorkflowStorage {
  readonly values = new Map<string, unknown>();

  async get(keyName: string): Promise<Record<string, unknown>> {
    return this.values.has(keyName) ? { [keyName]: structuredClone(this.values.get(keyName)) } : {};
  }

  async getAll(): Promise<Record<string, unknown>> {
    return Object.fromEntries(
      [...this.values.entries()].map(([keyName, value]) => [keyName, structuredClone(value)]),
    );
  }

  async set(items: Record<string, unknown>): Promise<void> {
    for (const [keyName, value] of Object.entries(items)) {
      this.values.set(keyName, structuredClone(value));
    }
  }

  async remove(keyName: string): Promise<void> {
    this.values.delete(keyName);
  }

  onlyEntry(): [string, Record<string, unknown>] {
    const entry = [...this.values.entries()][0];
    if (!entry) throw new Error('missing message workflow');
    return [entry[0], entry[1] as Record<string, unknown>];
  }
}

async function fixture() {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const address = new PublicKey(
    new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
  ).toBase58();
  const command = {
    type: 'SIGN_REVIEWED_API_INTENT' as const,
    tabId: 7,
    origin: 'https://collectorcrypt.com',
    routeKey: 'https://collectorcrypt.com/assets/solana/example',
    targetMint: key(4),
    address,
    chain: 'solana:localnet' as const,
    intent: {
      intentVersion: 1 as const,
      action: 'asset_preference' as const,
      chain: 'solana' as const,
      clusterGenesisHash: key(1),
      programId: key(2),
      signer: address,
      mint: key(4),
      acceptingOffers: true,
      issuedAtUnix: String(NOW_MS / 1_000),
      expiresAtUnix: String(NOW_MS / 1_000 + 300),
      nonce: '7de4ba54-d1c8-4df3-9e3d-6b3047160f72',
    },
    timeoutMs: 60_000,
  };
  const validated = await validateReviewedApiIntentSigningCommand(command, BigInt(NOW_MS / 1_000));
  const signingId = reviewedMessageSigningId(command, validated);
  const response = async () => ({
    address,
    signedMessageBase64: validated.messageBase64,
    signatureBase64: bytesToBase64(
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'Ed25519' },
          pair.privateKey,
          Uint8Array.from(validated.message),
        ),
      ),
    ),
  });
  return { address, command, validated, signingId, response };
}

function setup() {
  const storage = new MemoryStorage();
  const store = new ReviewedMessageWorkflowStore(storage, () => NOW_MS);
  const coordinator = new ReviewedMessageSigningCoordinator(store, () => NOW_MS);
  return { storage, store, coordinator };
}

describe('persisted reviewed-message prompt workflow', () => {
  it('serializes concurrent calls, prompts once, and reuses the authenticated completion', async () => {
    const value = setup();
    const data = await fixture();
    const requestSignature = vi.fn(data.response);
    const input = {
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      requestSignature,
      assertExecutionContext: async () => undefined,
      assertPostPrompt: async () => data.validated,
    };
    const [first, second] = await Promise.all([
      value.coordinator.sign(input),
      value.coordinator.sign(input),
    ]);
    expect(requestSignature).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);

    const restarted = new ReviewedMessageSigningCoordinator(value.store, () => NOW_MS);
    await expect(restarted.sign(input)).resolves.toEqual(first);
    expect(requestSignature).toHaveBeenCalledTimes(1);
  });

  it('requires explicit acknowledgement after an MV3 crash claim before another prompt', async () => {
    const value = setup();
    const data = await fixture();
    const record = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });
    await value.store.create(record);
    const [keyName, raw] = value.storage.onlyEntry();
    value.storage.values.set(keyName, {
      ...raw,
      revision: 1,
      promptClaim: {
        requestId: '92e6069c-6a1d-42b8-bc5d-03c02cdff076',
        requestedAtMs: NOW_MS,
      },
    });
    const requestSignature = vi.fn(data.response);
    const input = {
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      requestSignature,
      assertExecutionContext: async () => undefined,
      assertPostPrompt: async () => data.validated,
    };
    await expect(value.coordinator.sign(input)).rejects.toMatchObject({
      code: 'INTERRUPTED_MESSAGE_PROMPT',
    });
    expect(requestSignature).not.toHaveBeenCalled();
    await expect(value.store.listInterrupted()).resolves.toEqual([
      expect.objectContaining({
        signingId: data.signingId,
        reviewedMessage: data.command,
      }),
    ]);
    await value.coordinator.acknowledgeInterrupted(input);
    await expect(value.store.listInterrupted()).resolves.toEqual([]);
    await expect(value.coordinator.sign(input)).resolves.toMatchObject({ address: data.address });
    expect(requestSignature).toHaveBeenCalledOnce();
  });

  it('allows no prompt on an old document and binds the next explicit click to the reload', async () => {
    const value = setup();
    const data = await fixture();
    let currentDocument = DOCUMENT_B;
    const requestSignature = vi.fn(data.response);
    const sign = (authenticatedDocument: typeof DOCUMENT_A | typeof DOCUMENT_B) =>
      value.coordinator.sign({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        requestSignature,
        assertExecutionContext: async (expectedDocument) => {
          if (expectedDocument.documentEpoch !== currentDocument.documentEpoch) {
            throw new Error('DOCUMENT_CHANGED');
          }
        },
        assertPostPrompt: async () => data.validated,
      });

    await expect(sign(DOCUMENT_A)).rejects.toThrow(/DOCUMENT_CHANGED/);
    expect(requestSignature).not.toHaveBeenCalled();
    await expect(value.store.get(data.signingId)).resolves.toBeNull();

    currentDocument = DOCUMENT_B;
    await expect(sign(DOCUMENT_B)).resolves.toMatchObject({ address: data.address });
    expect(requestSignature).toHaveBeenCalledOnce();
  });

  it('prompts zero times when finalized asset ownership fails in the immediate preprompt check', async () => {
    const value = setup();
    const data = await fixture();
    const requestSignature = vi.fn(data.response);
    await expect(
      value.coordinator.sign({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        requestSignature,
        assertExecutionContext: async (_document, phase) => {
          if (phase === 'wallet_prompt') throw new Error('TARGET_OWNER_MISMATCH');
        },
        assertPostPrompt: async () => data.validated,
      }),
    ).rejects.toThrow(/TARGET_OWNER_MISMATCH/);
    expect(requestSignature).not.toHaveBeenCalled();
    await expect(value.store.get(data.signingId)).resolves.toBeNull();
  });

  it('retains an ambiguous asset-preference claim when ownership changes during the prompt', async () => {
    const value = setup();
    const data = await fixture();
    const requestSignature = vi.fn(data.response);
    await expect(
      value.coordinator.sign({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        requestSignature,
        assertExecutionContext: async () => undefined,
        assertPostPrompt: async () => {
          throw new Error('TARGET_OWNER_MISMATCH');
        },
      }),
    ).rejects.toThrow(/TARGET_OWNER_MISMATCH/);
    expect(requestSignature).toHaveBeenCalledOnce();
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      promptClaim: expect.any(Object),
      completion: null,
    });
  });

  it('retains a post-prompt reload claim until explicit ACK, then requires a new click', async () => {
    const value = setup();
    const data = await fixture();
    let currentDocument: AuthenticatedDocumentBinding = DOCUMENT_A;
    const requestSignature = vi.fn(data.response);
    const sign = (authenticatedDocument: typeof DOCUMENT_A | typeof DOCUMENT_B) =>
      value.coordinator.sign({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        requestSignature,
        assertExecutionContext: async (expectedDocument, phase) => {
          if (phase === 'post_wallet') currentDocument = DOCUMENT_B;
          if (expectedDocument.documentEpoch !== currentDocument.documentEpoch) {
            throw new Error('DOCUMENT_CHANGED');
          }
        },
        assertPostPrompt: async () => data.validated,
      });

    await expect(sign(DOCUMENT_A)).rejects.toThrow(/DOCUMENT_CHANGED/);
    expect(requestSignature).toHaveBeenCalledOnce();
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      promptClaim: expect.any(Object),
      completion: null,
      authenticatedDocument: DOCUMENT_A,
    });
    await expect(sign(DOCUMENT_B)).rejects.toMatchObject({
      code: 'MESSAGE_WORKFLOW_COLLISION',
    });
    expect(requestSignature).toHaveBeenCalledOnce();

    await value.coordinator.acknowledgeInterrupted({
      signingId: data.signingId,
      command: data.command,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
    });
    await expect(value.store.get(data.signingId)).resolves.toBeNull();
    await expect(sign(DOCUMENT_B)).resolves.toMatchObject({ address: data.address });
    expect(requestSignature).toHaveBeenCalledTimes(2);
  });

  it('rejects altered wallet bytes and retains an ambiguous prompt claim until explicit ACK', async () => {
    const value = setup();
    const data = await fixture();
    await expect(
      value.coordinator.sign({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        requestSignature: async () => ({
          ...(await data.response()),
          signedMessageBase64: bytesToBase64(new TextEncoder().encode('changed')),
        }),
        assertExecutionContext: async () => undefined,
        assertPostPrompt: async () => data.validated,
      }),
    ).rejects.toThrow(/changed the reviewed confirmation message/);
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      promptClaim: expect.any(Object),
      completion: null,
    });
    const input = {
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      requestSignature: vi.fn(data.response),
      assertExecutionContext: async () => undefined,
      assertPostPrompt: async () => data.validated,
    };
    await expect(value.coordinator.sign(input)).rejects.toMatchObject({
      code: 'INTERRUPTED_MESSAGE_PROMPT',
    });
    expect(input.requestSignature).not.toHaveBeenCalled();
    await value.coordinator.acknowledgeInterrupted(input);
    await expect(value.coordinator.sign(input)).resolves.toMatchObject({ address: data.address });
    expect(input.requestSignature).toHaveBeenCalledOnce();
  });

  it('retains an ambiguous claim when finalized maker readiness drifts after the prompt', async () => {
    const value = setup();
    const data = await fixture();
    const requestSignature = vi.fn(data.response);
    await expect(
      value.coordinator.sign({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: DOCUMENT_A,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        requestSignature,
        assertExecutionContext: async () => undefined,
        assertPostPrompt: async () => {
          throw new Error('SOURCE_DELEGATE_MISSING');
        },
      }),
    ).rejects.toThrow(/SOURCE_DELEGATE_MISSING/);
    expect(requestSignature).toHaveBeenCalledOnce();
    await expect(value.store.get(data.signingId)).resolves.toMatchObject({
      promptClaim: expect.any(Object),
      completion: null,
    });
  });

  it('rejects persisted full-command tamper even when the message fields look reusable', async () => {
    const value = setup();
    const data = await fixture();
    const record = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });
    await value.store.create(record);
    const [keyName, raw] = value.storage.onlyEntry();
    value.storage.values.set(keyName, {
      ...raw,
      command: {
        ...(raw.command as Record<string, unknown>),
        targetMint: key(99),
      },
    });
    await expect(value.store.get(data.signingId)).rejects.toMatchObject({
      code: 'MESSAGE_WORKFLOW_TAMPERED',
    });
  });

  it('rejects a persisted authenticated-document swap and null document identity', async () => {
    const value = setup();
    const data = await fixture();
    const record = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });
    await value.store.create(record);
    const [keyName, raw] = value.storage.onlyEntry();
    value.storage.values.set(keyName, { ...raw, authenticatedDocument: DOCUMENT_B });
    await expect(value.store.get(data.signingId)).rejects.toMatchObject({
      code: 'MESSAGE_WORKFLOW_TAMPERED',
    });
    await expect(
      createReviewedMessageWorkflowRecord({
        signingId: data.signingId,
        command: data.command,
        authenticatedDocument: {
          documentId: null,
          documentEpoch: DOCUMENT_A.documentEpoch,
        } as never,
        validated: data.validated,
        expiresAtMs: NOW_MS + 300_000,
        nowMs: NOW_MS,
      }),
    ).rejects.toThrow();
  });

  it('retains live crash claims but purges their raw records only after expiry', async () => {
    const value = setup();
    const data = await fixture();
    const record = await createReviewedMessageWorkflowRecord({
      signingId: data.signingId,
      command: data.command,
      authenticatedDocument: DOCUMENT_A,
      validated: data.validated,
      expiresAtMs: NOW_MS + 300_000,
      nowMs: NOW_MS,
    });
    await value.store.create(record);
    const [keyName, raw] = value.storage.onlyEntry();
    value.storage.values.set(keyName, {
      ...raw,
      revision: 1,
      promptClaim: {
        requestId: '92e6069c-6a1d-42b8-bc5d-03c02cdff076',
        requestedAtMs: NOW_MS,
      },
    });
    await expect(value.store.purgeInvalidOrExpired()).resolves.toBe(0);
    expect(value.storage.values.size).toBe(1);
    const expired = new ReviewedMessageWorkflowStore(value.storage, () => NOW_MS + 300_000);
    await expect(expired.purgeInvalidOrExpired()).resolves.toBe(1);
    expect(value.storage.values.size).toBe(0);
  });

  it('purges obsolete exact-family v1 signature records and preserves unrelated storage', async () => {
    const value = setup();
    value.storage.values.set('desk:reviewed-message:v1:api:offer_attempt:legacy', {
      signatureBase64: 'sensitive-v1-signature',
    });
    value.storage.values.set('desk:reviewed-message:v1:', { keep: true });
    value.storage.values.set('unrelated:setting', { keep: true });
    await expect(value.store.purgeInvalidOrExpired()).resolves.toBe(2);
    expect(value.storage.values.has('desk:reviewed-message:v1:api:offer_attempt:legacy')).toBe(
      false,
    );
    expect(value.storage.values.has('desk:reviewed-message:v1:')).toBe(false);
    expect(value.storage.values.has('unrelated:setting')).toBe(true);
  });
});
