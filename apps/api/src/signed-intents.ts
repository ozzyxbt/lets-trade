export type SignedIntentPayload =
  | {
      readonly intentVersion: 1;
      readonly action: 'cancel_observation';
      readonly chain: 'solana';
      readonly clusterGenesisHash: string;
      readonly programId: string;
      readonly signer: string;
      readonly offerHash: string;
      readonly txSignature: string;
      readonly issuedAtUnix: string;
      readonly expiresAtUnix: string;
      readonly nonce: string;
    }
  | {
      readonly intentVersion: 1;
      readonly action: 'offer_attempt';
      readonly chain: 'solana';
      readonly clusterGenesisHash: string;
      readonly programId: string;
      readonly signer: string;
      readonly offerHash: string;
      readonly txSignature: string;
      readonly outcome: 'submitted' | 'failed';
      readonly errorCode: string | null;
      readonly issuedAtUnix: string;
      readonly expiresAtUnix: string;
      readonly nonce: string;
    }
  | {
      readonly intentVersion: 1;
      readonly action: 'asset_preference';
      readonly chain: 'solana';
      readonly clusterGenesisHash: string;
      readonly programId: string;
      readonly signer: string;
      readonly mint: string;
      readonly acceptingOffers: boolean;
      readonly issuedAtUnix: string;
      readonly expiresAtUnix: string;
      readonly nonce: string;
    };

const PREFIX = 'DESK_SIGNED_INTENT\u0000';

/**
 * Browser-compatible deterministic signing bytes. The mirrored public helper
 * lives in @desk/api-client and both packages pin this layout with golden tests.
 */
export function encodeSignedIntent(intent: SignedIntentPayload): Uint8Array {
  const common = [
    intent.intentVersion,
    intent.action,
    intent.chain,
    intent.clusterGenesisHash,
    intent.programId,
    intent.signer,
  ];
  const fields =
    intent.action === 'cancel_observation'
      ? [
          ...common,
          intent.offerHash,
          intent.txSignature,
          intent.issuedAtUnix,
          intent.expiresAtUnix,
          intent.nonce,
        ]
      : intent.action === 'offer_attempt'
        ? [
            ...common,
            intent.offerHash,
            intent.txSignature,
            intent.outcome,
            intent.errorCode,
            intent.issuedAtUnix,
            intent.expiresAtUnix,
            intent.nonce,
          ]
        : [
            ...common,
            intent.mint,
            intent.acceptingOffers,
            intent.issuedAtUnix,
            intent.expiresAtUnix,
            intent.nonce,
          ];
  return new TextEncoder().encode(`${PREFIX}${JSON.stringify(fields)}`);
}
