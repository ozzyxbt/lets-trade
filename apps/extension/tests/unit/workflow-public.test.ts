import { describe, expect, it } from 'vitest';

import { projectPublicTransactionWorkflow } from '../../src/transactions/workflow-public';

describe('public transaction workflow projection', () => {
  it('exposes only prompt and handoff status, never private correlation fields', () => {
    const projected = projectPublicTransactionWorkflow(
      {
        workflowId: 'cancel:projection',
        reviewedTransaction: { type: 'redacted-fixture' },
        orchestration: { phase: 'awaiting_signature', sendAttempts: 0 },
        walletPromptClaim: {
          phase: 'prelaunch',
          generation: 2,
          requestId: '7de4ba54-d1c8-4df3-9e3d-6b3047160f72',
          requestedAtMs: 1_800_000_000_000,
          walletSession: {
            confirmationId: '11111111-1111-4111-8111-111111111111',
            revision: 1,
            sidePanelDocumentId: 'side-panel-document',
            prelaunchVerifiedAtMs: 1_800_000_000_000,
            sessionExpiresAtMs: 1_800_000_600_000,
          },
        },
        trustedSignerHandoff: {
          version: 1,
          phase: 'launch_attempted',
          requestId: '7de4ba54-d1c8-4df3-9e3d-6b3047160f72',
          requestDigestHex: 'ab'.repeat(32),
          operation: 'signTransaction',
          expectedAddress: '11111111111111111111111111111111',
          payloadDigestHex: 'cd'.repeat(32),
          expectedSignerTabId: 91,
          issuedAtMs: 1_800_000_000_000,
          expiresAtMs: 1_800_000_060_000,
          recoveryExpiresAtMs: 1_800_000_600_000,
          launchAttemptedAtMs: 1_800_000_000_001,
        },
        sendClaim: null,
        altLifecycleState: null,
        expiresAtMs: 1_800_000_600_000,
      } as never,
      { documentMatches: true },
    );

    expect(projected).toMatchObject({
      walletPromptClaim: { phase: 'prelaunch', requestedAtMs: 1_800_000_000_000 },
      trustedSignerHandoffPhase: 'launch_attempted',
    });
    const serialized = JSON.stringify(projected);
    for (const forbidden of [
      'requestId',
      'requestDigestHex',
      'payloadDigestHex',
      'expectedSignerTabId',
      'capability',
      'claimId',
      'confirmationId',
      'sidePanelDocumentId',
      'prelaunchVerifiedAtMs',
      'sessionExpiresAtMs',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});
