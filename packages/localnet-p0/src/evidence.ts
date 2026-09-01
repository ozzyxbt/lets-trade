const SHA256_HEX = /^[0-9a-f]{64}$/u;

type SummaryBenchmarkOutcome = Readonly<{
  outcome: 'success' | 'failure';
  nftCount: number;
  wireSize: number;
  packetLimit: number;
  totalAccountCount: number;
  staticAccountCount: number;
  lookupWritableCount: number;
  lookupReadonlyCount: number;
  simulationUnitsConsumed: readonly number[];
  submittedResult: null | Readonly<{
    err: null;
    commitment: 'finalized';
    computeUnitsConsumed: number | null;
    allDestinationAtasAbsentBeforeSubmission: true;
  }>;
  reason?: 'packet_limit' | 'simulation_failure';
  programConfigEvaluated?: boolean;
}>;

export type LocalnetReportForSummary = Readonly<{
  generatedAt: string;
  source: Readonly<{ programArtifactSha256: string }>;
  toolchain: Readonly<{
    validator: string;
    solana: string;
    splToken: string;
  }>;
  program: Readonly<{
    configuredMaxGiveNfts: number;
    safeMaxRecommendation: number | null;
    safeMaxRecommendationScope: string;
    productionConfigurationChangedByHarness: boolean;
    localSeededConfigurationAlignedWithRecommendation: boolean;
  }>;
  benchmarkPolicy: Readonly<{
    repeatedNativeRunsPerN: number;
    isolatedDisposableTakerPerBenchmarkN: boolean;
    allDestinationAtasAbsentBeforeEachSubmittedBenchmark: boolean;
    submitsOnlyCandidatesWhoseRepeatedSimulationsAllSucceeded: boolean;
    requiresFinalizedExecutionForSafeMax: boolean;
    requiresImmediateFirstFailureBoundaryForSafeMax: boolean;
    contiguousFinalizedSuccessThrough: number;
    firstFailureN: number | null;
    safeMaxCriteriaMet: boolean;
  }>;
  benchmarkOutcomes: readonly SummaryBenchmarkOutcome[];
  lookupTables: readonly Readonly<{
    frozen: boolean;
    commitment: string;
  }>[];
  localDeploymentVerification: Readonly<{ passed: boolean }>;
  negativeCases: Readonly<{
    allExpectedFailuresSubmittedAndFinalized: boolean;
    replay: Readonly<{ economicStateUnchanged: boolean }>;
    unauthorizedTaker: Readonly<{ economicStateUnchanged: boolean }>;
    expiredOffer: Readonly<{ economicStateUnchanged: boolean }>;
    lateInvalidMakerLegRollback: Readonly<{
      allEarlierNftUsdcAndReceiptEffectsRolledBack: boolean;
    }>;
    revokedDelegation: Readonly<{ economicStateUnchanged: boolean }>;
    cancellation: Readonly<{ economicStateUnchanged: boolean }>;
    competingDoubleFill: Readonly<{
      exactlyOneFillReceipt: boolean;
      exactlyOneEconomicSettlement: boolean;
    }>;
  }>;
  restart: Readonly<{ preserved: boolean }>;
}>;

function assertPassingCandidate(report: LocalnetReportForSummary): void {
  if (!SHA256_HEX.test(report.source.programArtifactSha256)) {
    throw new Error('Program artifact hash is not lowercase SHA-256.');
  }
  if (
    report.program.configuredMaxGiveNfts !== 2 ||
    report.program.safeMaxRecommendation !== 2 ||
    report.program.safeMaxRecommendationScope !== 'local_test_candidate_only' ||
    report.program.productionConfigurationChangedByHarness ||
    !report.program.localSeededConfigurationAlignedWithRecommendation ||
    !report.benchmarkPolicy.safeMaxCriteriaMet ||
    report.benchmarkPolicy.contiguousFinalizedSuccessThrough !== 2 ||
    report.benchmarkPolicy.firstFailureN !== 3
  ) {
    throw new Error('Report does not establish the exact local max-two candidate.');
  }
  if (
    !report.benchmarkPolicy.isolatedDisposableTakerPerBenchmarkN ||
    !report.benchmarkPolicy.allDestinationAtasAbsentBeforeEachSubmittedBenchmark ||
    !report.benchmarkPolicy.submitsOnlyCandidatesWhoseRepeatedSimulationsAllSucceeded ||
    !report.benchmarkPolicy.requiresFinalizedExecutionForSafeMax ||
    !report.benchmarkPolicy.requiresImmediateFirstFailureBoundaryForSafeMax
  ) {
    throw new Error('Report benchmark policy is incomplete.');
  }
  if (
    report.lookupTables.length === 0 ||
    !report.lookupTables.every(
      (lookupTable) => lookupTable.frozen && lookupTable.commitment === 'finalized',
    )
  ) {
    throw new Error('Report lookup-table lifecycle evidence is incomplete.');
  }
  if (
    !report.negativeCases.allExpectedFailuresSubmittedAndFinalized ||
    !report.negativeCases.replay.economicStateUnchanged ||
    !report.negativeCases.unauthorizedTaker.economicStateUnchanged ||
    !report.negativeCases.expiredOffer.economicStateUnchanged ||
    !report.negativeCases.lateInvalidMakerLegRollback
      .allEarlierNftUsdcAndReceiptEffectsRolledBack ||
    !report.negativeCases.revokedDelegation.economicStateUnchanged ||
    !report.negativeCases.cancellation.economicStateUnchanged ||
    !report.negativeCases.competingDoubleFill.exactlyOneFillReceipt ||
    !report.negativeCases.competingDoubleFill.exactlyOneEconomicSettlement ||
    !report.localDeploymentVerification.passed ||
    !report.restart.preserved
  ) {
    throw new Error('Report negative-case, local verifier, or restart evidence is incomplete.');
  }
}

export function createSanitizedLocalnetSummary(
  report: LocalnetReportForSummary,
  fullReportSha256: string,
) {
  if (!SHA256_HEX.test(fullReportSha256)) {
    throw new Error('Full report hash is not lowercase SHA-256.');
  }
  assertPassingCandidate(report);

  const benchmarkOutcomes = report.benchmarkOutcomes.map((outcome) => {
    const common = {
      nftCount: outcome.nftCount,
      outcome: outcome.outcome,
      wireSize: outcome.wireSize,
      packetLimit: outcome.packetLimit,
      totalAccountCount: outcome.totalAccountCount,
      staticAccountCount: outcome.staticAccountCount,
      lookupWritableCount: outcome.lookupWritableCount,
      lookupReadonlyCount: outcome.lookupReadonlyCount,
    };
    if (outcome.outcome === 'success') {
      if (
        outcome.submittedResult === null ||
        outcome.submittedResult.err !== null ||
        outcome.submittedResult.commitment !== 'finalized' ||
        !outcome.submittedResult.allDestinationAtasAbsentBeforeSubmission
      ) {
        throw new Error(`N=${outcome.nftCount} lacks finalized success evidence.`);
      }
      return {
        ...common,
        simulationUnitsConsumed: [...outcome.simulationUnitsConsumed],
        finalizedExecution: {
          passed: true,
          computeUnitsConsumed: outcome.submittedResult.computeUnitsConsumed,
          allDestinationAtasAbsentBeforeSubmission: true,
        },
      };
    }
    if (
      outcome.reason !== 'packet_limit' ||
      outcome.submittedResult !== null ||
      outcome.simulationUnitsConsumed.length !== 0 ||
      outcome.programConfigEvaluated !== false
    ) {
      throw new Error(`N=${outcome.nftCount} is not a transport packet-boundary failure.`);
    }
    return {
      ...common,
      failureStage: 'transport_packet_limit_before_simulation',
      programOrConfigEvaluated: false,
    };
  });

  return {
    schemaVersion: 2,
    evidenceKind: 'sanitized_native_local_validator_candidate',
    generatedAt: report.generatedAt,
    deploymentProof: false,
    releaseEvidence: false,
    notes: [
      'Generated mechanically from one exact disposable native-localnet run; this is candidate evidence only.',
      'Disposable addresses, signatures, keypairs, genesis hash, and transaction logs are intentionally omitted.',
      'The unsanitized machine report remains gitignored at .local/localnet-p0/evidence/report.json.',
    ],
    source: {
      programArtifactSha256: report.source.programArtifactSha256,
      fullReportSha256,
    },
    toolchain: { ...report.toolchain },
    localCandidate: {
      configuredMaxGiveNfts: report.program.configuredMaxGiveNfts,
      safeMaxRecommendation: report.program.safeMaxRecommendation,
      safeMaxScope: report.program.safeMaxRecommendationScope,
      configurationAlignedWithRecommendation:
        report.program.localSeededConfigurationAlignedWithRecommendation,
      productionConfigurationChanged: report.program.productionConfigurationChangedByHarness,
    },
    benchmarkPolicy: {
      repeatedNativeSimulationRunsPerPacketSafeN: report.benchmarkPolicy.repeatedNativeRunsPerN,
      isolatedDisposableTakerPerBenchmarkN:
        report.benchmarkPolicy.isolatedDisposableTakerPerBenchmarkN,
      allDestinationAtasAbsentBeforeEachSubmittedBenchmark:
        report.benchmarkPolicy.allDestinationAtasAbsentBeforeEachSubmittedBenchmark,
      onlyRepeatedSimulationSuccessesSubmitted:
        report.benchmarkPolicy.submitsOnlyCandidatesWhoseRepeatedSimulationsAllSucceeded,
      safeMaxRequiresFinalizedExecution:
        report.benchmarkPolicy.requiresFinalizedExecutionForSafeMax,
      safeMaxRequiresImmediateFirstFailureBoundary:
        report.benchmarkPolicy.requiresImmediateFirstFailureBoundaryForSafeMax,
      contiguousFinalizedSuccessThroughN: report.benchmarkPolicy.contiguousFinalizedSuccessThrough,
      firstFailureN: report.benchmarkPolicy.firstFailureN,
      safeMaxCriteriaMet: report.benchmarkPolicy.safeMaxCriteriaMet,
    },
    benchmarkOutcomes,
    exactPerOfferLookupTables: {
      count: report.lookupTables.length,
      sharedUnionTableUsed: false,
      allSnapshotsExactFrozenAndFinalized: true,
    },
    localDeploymentVerification: {
      passed: true,
      scope: 'disposable_native_localnet_only',
      deploymentProof: false,
      releaseEvidence: false,
    },
    negativeCases: {
      allExpectedFailuresSubmittedAndFinalized:
        report.negativeCases.allExpectedFailuresSubmittedAndFinalized,
      replayRejectedWithoutStateChange: report.negativeCases.replay.economicStateUnchanged,
      unauthorizedTakerRejectedWithoutStateChange:
        report.negativeCases.unauthorizedTaker.economicStateUnchanged,
      expiredOfferRejectedWithoutStateChange:
        report.negativeCases.expiredOffer.economicStateUnchanged,
      lateInvalidMakerNftLegRolledBackAllEarlierNftUsdcAndReceiptEffects:
        report.negativeCases.lateInvalidMakerLegRollback
          .allEarlierNftUsdcAndReceiptEffectsRolledBack,
      revokedDelegateRejectedWithoutStateChange:
        report.negativeCases.revokedDelegation.economicStateUnchanged,
      cancelAndIdempotentCancelRejectedFillWithoutEconomicStateChange:
        report.negativeCases.cancellation.economicStateUnchanged,
      competingDoubleFillProducedExactlyOneSettlementAndReceipt:
        report.negativeCases.competingDoubleFill.exactlyOneFillReceipt &&
        report.negativeCases.competingDoubleFill.exactlyOneEconomicSettlement,
    },
    restart: {
      finalizedLifecycleStatePreserved: report.restart.preserved,
    },
  } as const;
}
