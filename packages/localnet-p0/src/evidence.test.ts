import { describe, expect, it } from 'vitest';

import { createSanitizedLocalnetSummary, type LocalnetReportForSummary } from './evidence.js';

function passingReport(): LocalnetReportForSummary {
  const success = (nftCount: number, units: number) => ({
    outcome: 'success' as const,
    nftCount,
    wireSize: 900 + nftCount,
    packetLimit: 1232,
    totalAccountCount: 20 + nftCount,
    staticAccountCount: 8,
    lookupWritableCount: 4,
    lookupReadonlyCount: 8 + nftCount,
    simulationUnitsConsumed: [units, units, units],
    submittedResult: {
      err: null,
      commitment: 'finalized' as const,
      computeUnitsConsumed: units,
      allDestinationAtasAbsentBeforeSubmission: true as const,
    },
  });
  const packetFailure = (nftCount: number) => ({
    outcome: 'failure' as const,
    nftCount,
    wireSize: 1232 + nftCount,
    packetLimit: 1232,
    totalAccountCount: 30 + nftCount,
    staticAccountCount: 10,
    lookupWritableCount: 6,
    lookupReadonlyCount: 14 + nftCount,
    simulationUnitsConsumed: [] as const,
    submittedResult: null,
    reason: 'packet_limit' as const,
    programConfigEvaluated: false,
  });

  return {
    generatedAt: '2026-08-26T13:58:01.031Z',
    source: { programArtifactSha256: '1'.repeat(64) },
    toolchain: {
      validator: 'solana-test-validator 2.3.0',
      solana: 'solana-cli 2.3.0',
      splToken: 'spl-token-cli 5.3.0',
    },
    program: {
      configuredMaxGiveNfts: 2,
      safeMaxRecommendation: 2,
      safeMaxRecommendationScope: 'local_test_candidate_only',
      productionConfigurationChangedByHarness: false,
      localSeededConfigurationAlignedWithRecommendation: true,
    },
    benchmarkPolicy: {
      repeatedNativeRunsPerN: 3,
      isolatedDisposableTakerPerBenchmarkN: true,
      allDestinationAtasAbsentBeforeEachSubmittedBenchmark: true,
      submitsOnlyCandidatesWhoseRepeatedSimulationsAllSucceeded: true,
      requiresFinalizedExecutionForSafeMax: true,
      requiresImmediateFirstFailureBoundaryForSafeMax: true,
      contiguousFinalizedSuccessThrough: 2,
      firstFailureN: 3,
      safeMaxCriteriaMet: true,
    },
    benchmarkOutcomes: [
      success(1, 139_872),
      success(2, 188_640),
      packetFailure(3),
      packetFailure(4),
    ],
    lookupTables: Array.from({ length: 9 }, () => ({
      frozen: true,
      commitment: 'finalized',
    })),
    localDeploymentVerification: { passed: true },
    negativeCases: {
      allExpectedFailuresSubmittedAndFinalized: true,
      replay: { economicStateUnchanged: true },
      unauthorizedTaker: { economicStateUnchanged: true },
      expiredOffer: { economicStateUnchanged: true },
      lateInvalidMakerLegRollback: {
        allEarlierNftUsdcAndReceiptEffectsRolledBack: true,
      },
      revokedDelegation: { economicStateUnchanged: true },
      cancellation: { economicStateUnchanged: true },
      competingDoubleFill: {
        exactlyOneFillReceipt: true,
        exactlyOneEconomicSettlement: true,
      },
    },
    restart: { preserved: true },
  };
}

describe('sanitized local-validator evidence', () => {
  it('projects only retained candidate evidence and binds the ignored full report hash', () => {
    const summary = createSanitizedLocalnetSummary(passingReport(), '2'.repeat(64));

    expect(summary.source).toEqual({
      programArtifactSha256: '1'.repeat(64),
      fullReportSha256: '2'.repeat(64),
    });
    expect(summary.localCandidate.safeMaxRecommendation).toBe(2);
    expect(summary.localDeploymentVerification).toEqual({
      passed: true,
      scope: 'disposable_native_localnet_only',
      deploymentProof: false,
      releaseEvidence: false,
    });
    expect(summary.benchmarkOutcomes).toHaveLength(4);
    expect(summary.benchmarkOutcomes[1]).toMatchObject({
      nftCount: 2,
      simulationUnitsConsumed: [188_640, 188_640, 188_640],
      finalizedExecution: {
        passed: true,
        computeUnitsConsumed: 188_640,
        allDestinationAtasAbsentBeforeSubmission: true,
      },
    });
    expect(summary.benchmarkOutcomes[2]).toMatchObject({
      nftCount: 3,
      failureStage: 'transport_packet_limit_before_simulation',
      programOrConfigEvaluated: false,
    });
    const retainedKeys = new Set<string>();
    JSON.stringify(summary, (key, value: unknown) => {
      if (key.length > 0) retainedKeys.add(key);
      return value;
    });
    expect(retainedKeys).not.toContain('offerHash');
    expect(retainedKeys).not.toContain('signature');
    expect(retainedKeys).not.toContain('rpcUrl');
    expect(retainedKeys).not.toContain('genesisHash');
    expect(retainedKeys).not.toContain('programId');
    expect(retainedKeys).not.toContain('usdcMint');
  });

  it('refuses to retain a failed or malformed candidate run', () => {
    const passing = passingReport();
    const failedNegative: LocalnetReportForSummary = {
      ...passing,
      negativeCases: {
        ...passing.negativeCases,
        replay: { economicStateUnchanged: false },
      },
    };
    expect(() => createSanitizedLocalnetSummary(failedNegative, '2'.repeat(64))).toThrow(
      'negative-case, local verifier, or restart evidence is incomplete',
    );
    expect(() =>
      createSanitizedLocalnetSummary(
        { ...passingReport(), localDeploymentVerification: { passed: false } },
        '2'.repeat(64),
      ),
    ).toThrow('negative-case, local verifier, or restart evidence is incomplete');
    expect(() => createSanitizedLocalnetSummary(passingReport(), 'not-a-hash')).toThrow(
      'Full report hash',
    );
  });
});
