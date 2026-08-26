import { describe, expect, it } from 'vitest';

import type { ReviewedTransactionCommand } from '../../src/bridge/reviewed-signing';
import {
  matchesActiveReviewedRecoveryRoute,
  matchesReviewedWorkflowHistoricalDocument,
  matchesReviewedWorkflowRouteAndSigner,
} from '../../src/transactions/workflow-prerequisite';
import type { TransactionWorkflowRecord } from '../../src/transactions/workflow-store';

const command = {
  tabId: 8,
  origin: 'https://collectorcrypt.com',
  routeKey: 'https://collectorcrypt.com/assets/solana/mint-a',
  targetMint: 'mint-a',
  address: 'maker-a',
  chain: 'solana:localnet',
} as const;
const record = {
  reviewedTransaction: { ...command, tabId: 7 } as ReviewedTransactionCommand,
  authenticatedDocument: { documentId: 'document-a', documentEpoch: 'document-a' },
} as TransactionWorkflowRecord;

describe('reviewed workflow prerequisite binding', () => {
  it('matches an exact restored route even when the browser assigned a new tab ID', () => {
    expect(
      matchesActiveReviewedRecoveryRoute(command, {
        tabId: 99,
        origin: command.origin,
        routeKey: command.routeKey,
        targetMint: command.targetMint,
        chain: command.chain,
      }),
    ).toBe(true);
    expect(
      matchesActiveReviewedRecoveryRoute(command, {
        tabId: 99,
        origin: command.origin,
        routeKey: command.routeKey,
        targetMint: 'mint-b',
        chain: command.chain,
      }),
    ).toBe(false);
  });

  it('allows historical transaction proof across a new tab/document only for the same route and signer', () => {
    expect(matchesReviewedWorkflowRouteAndSigner(record, command)).toBe(true);
    expect(
      matchesReviewedWorkflowHistoricalDocument(record, command, {
        documentId: 'document-b',
        documentEpoch: 'document-b',
      }),
    ).toBe(false);
  });

  it.each([
    ['origin', { origin: 'https://phygitals.com' }],
    ['route', { routeKey: 'https://collectorcrypt.com/assets/solana/mint-b' }],
    ['mint', { targetMint: 'mint-b' }],
    ['signer', { address: 'maker-b' }],
    ['chain', { chain: 'solana:devnet' as const }],
  ])('rejects a changed %s in historical workflow proof', (_label, changed) => {
    expect(matchesReviewedWorkflowRouteAndSigner(record, { ...command, ...changed })).toBe(false);
  });
});
