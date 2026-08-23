import type { DeskRepository, StoredOffer } from '@desk/db';

export type OfferValidityObservation =
  | { readonly state: 'valid'; readonly slot: string }
  | { readonly state: 'stale'; readonly slot: string; readonly reason: string }
  | { readonly state: 'expired'; readonly slot: string; readonly chainUnix: string }
  | { readonly state: 'cancelled'; readonly slot: string; readonly reason: string }
  | { readonly state: 'fill_dropped'; readonly slot: string; readonly txSignature: string };

export interface OfferValidityProbe {
  probe(offer: StoredOffer): Promise<OfferValidityObservation>;
}

/**
 * Reconciles invalidity projections only. It deliberately has no settled
 * branch; settlement can enter the repository only through verified chain events.
 */
export async function reconcileOfferValidity(
  repository: DeskRepository,
  probe: OfferValidityProbe,
  offerHash: string,
): Promise<boolean> {
  const offer = await repository.getOffer(offerHash);
  if (offer === null || offer.status === 'settled') return false;
  const observation = await probe.probe(offer);
  switch (observation.state) {
    case 'valid':
      return false;
    case 'fill_dropped':
      return repository.revertDroppedFill({
        offerHash,
        txSignature: observation.txSignature,
        finalizedSlot: observation.slot,
      });
    case 'stale':
      return repository.projectOfferStatus({
        offerHash,
        status: 'stale',
        reason: observation.reason,
        slot: observation.slot,
        commitment: 'finalized',
      });
    case 'cancelled':
      return repository.projectOfferStatus({
        offerHash,
        status: 'cancelled',
        reason: observation.reason,
        slot: observation.slot,
        commitment: 'finalized',
      });
    case 'expired':
      if (BigInt(observation.chainUnix) < BigInt(offer.expiryUnix)) return false;
      return repository.projectOfferStatus({
        offerHash,
        status: 'expired',
        reason: 'chain_clock_expired',
        slot: observation.slot,
        commitment: 'finalized',
      });
  }
}

export async function reconcileOfferBatch(
  repository: DeskRepository,
  probe: OfferValidityProbe,
  offerHashes: readonly string[],
): Promise<number> {
  let changed = 0;
  for (const offerHash of offerHashes) {
    if (await reconcileOfferValidity(repository, probe, offerHash)) changed += 1;
  }
  return changed;
}
