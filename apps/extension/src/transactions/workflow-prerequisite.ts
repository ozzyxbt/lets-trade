import {
  sameAuthenticatedDocument,
  type AuthenticatedDocumentBinding,
} from '../bridge/authenticated-document';
import type { ReviewedTransactionCommand } from '../bridge/reviewed-signing';
import type { TransactionWorkflowRecord } from './workflow-store';

export type ReviewedWorkflowPrerequisiteCommand = Readonly<{
  tabId: number;
  origin: string;
  routeKey: string;
  targetMint: string;
  address: string;
  chain: ReviewedTransactionCommand['chain'];
}>;

export type ActiveReviewedRecoveryContext = Readonly<{
  tabId: number;
  origin: string;
  routeKey: string;
  targetMint: string;
  chain: ReviewedTransactionCommand['chain'];
}>;

/** A recovered tab ID is deliberately not an authorization field here. */
export function matchesActiveReviewedRecoveryRoute(
  command: ReviewedWorkflowPrerequisiteCommand,
  active: ActiveReviewedRecoveryContext,
): boolean {
  return (
    command.origin === active.origin &&
    command.routeKey === active.routeKey &&
    command.targetMint === active.targetMint &&
    command.chain === active.chain
  );
}

/**
 * Historical transaction evidence may cross a reload/browser restore only for
 * a new, independently authenticated lifecycle-message prompt. The exact
 * route, asset, chain, and signer remain immutable.
 */
export function matchesReviewedWorkflowRouteAndSigner(
  record: Pick<TransactionWorkflowRecord, 'reviewedTransaction'>,
  command: ReviewedWorkflowPrerequisiteCommand,
): boolean {
  const reviewed = record.reviewedTransaction;
  return (
    reviewed.origin === command.origin &&
    reviewed.routeKey === command.routeKey &&
    reviewed.targetMint === command.targetMint &&
    reviewed.address === command.address &&
    reviewed.chain === command.chain
  );
}

export function matchesReviewedWorkflowHistoricalDocument(
  record: Pick<TransactionWorkflowRecord, 'reviewedTransaction' | 'authenticatedDocument'>,
  command: ReviewedWorkflowPrerequisiteCommand,
  authenticatedDocument: AuthenticatedDocumentBinding,
): boolean {
  return (
    matchesReviewedWorkflowRouteAndSigner(record, command) &&
    record.reviewedTransaction.tabId === command.tabId &&
    sameAuthenticatedDocument(record.authenticatedDocument, authenticatedDocument)
  );
}
