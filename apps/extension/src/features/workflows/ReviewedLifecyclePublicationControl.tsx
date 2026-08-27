import { useEffect, useState } from 'react';

import { TRUSTED_WALLET_TRANSPORT_AVAILABLE } from '../../bridge/wallet-transport-policy';
import { Badge } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import {
  buildReviewedLifecycleCommand,
  signAndRecordReviewedLifecycle,
  type LifecycleWalletBinding,
} from './reviewed-lifecycle-publication';

type CommonProps = Readonly<{
  wallet: LifecycleWalletBinding;
  programId: string;
  expectedClusterGenesisHash: string;
  canonicalOfferBase64: string;
  offerHash: string;
  workflowId: string;
  txSignature: string;
  economicActionsEnabled: boolean;
}>;

type Props =
  | (CommonProps & Readonly<{ action: 'cancel_observation' }>)
  | (CommonProps &
      Readonly<{
        action: 'offer_attempt';
        outcome: 'submitted' | 'failed';
        errorCode: string | null;
      }>);

function identity(props: Props): string {
  return [
    props.action,
    props.offerHash,
    props.workflowId,
    props.txSignature,
    props.wallet.address,
    props.action === 'offer_attempt' ? props.outcome : '',
    props.action === 'offer_attempt' ? (props.errorCode ?? '') : '',
  ].join('\u0000');
}

export function ReviewedLifecyclePublicationControl(props: Props) {
  const [command, setCommand] = useState<
    Awaited<ReturnType<typeof buildReviewedLifecycleCommand>> | undefined
  >();
  const [busy, setBusy] = useState(false);
  const [recorded, setRecorded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bindingIdentity = identity(props);

  useEffect(() => {
    setCommand(undefined);
    setRecorded(false);
    setError(null);
  }, [bindingIdentity]);

  const submit = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const common = {
        wallet: props.wallet,
        programId: props.programId,
        expectedClusterGenesisHash: props.expectedClusterGenesisHash,
        canonicalOfferBase64: props.canonicalOfferBase64,
        offerHash: props.offerHash,
        workflowId: props.workflowId,
        txSignature: props.txSignature,
        issuedAtUnix: BigInt(Math.floor(Date.now() / 1_000)),
      };
      const exactCommand =
        command ??
        (await (props.action === 'offer_attempt'
          ? buildReviewedLifecycleCommand({
              ...common,
              action: props.action,
              outcome: props.outcome,
              errorCode: props.errorCode,
            })
          : buildReviewedLifecycleCommand({ ...common, action: props.action })));
      // Retain the exact short-lived command so an immediate ambiguous API
      // retry reuses its nonce, timestamps, message-workflow completion, and
      // signature instead of creating a conflicting observation.
      setCommand(exactCommand);
      await signAndRecordReviewedLifecycle({
        economicActionsEnabled: props.economicActionsEnabled,
        trustedTransportAvailable: TRUSTED_WALLET_TRANSPORT_AVAILABLE,
        command: exactCommand,
      });
      setRecorded(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Lifecycle publication failed closed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 rounded-xl border border-white/8 p-3 text-xs">
      <div className="flex items-center justify-between gap-3">
        <p className="font-semibold text-slate-200">
          {props.action === 'cancel_observation'
            ? 'Record finalized cancellation'
            : 'Record exact settlement attempt'}
        </p>
        {recorded ? <Badge tone="good">recorded</Badge> : null}
      </div>
      <p className="leading-relaxed text-slate-500">
        This API write is a separate, short-lived wallet signature bound to the exact transaction
        workflow and signature. It cannot send or retry a Solana transaction.
      </p>
      <Button
        className="w-full"
        variant="secondary"
        disabled={
          busy || recorded || !props.economicActionsEnabled || !TRUSTED_WALLET_TRANSPORT_AVAILABLE
        }
        onClick={() => void submit()}
      >
        {busy
          ? 'Signing exact API intent…'
          : recorded
            ? 'Lifecycle observation recorded'
            : TRUSTED_WALLET_TRANSPORT_AVAILABLE
              ? 'Sign and record exact lifecycle intent'
              : 'Trusted signer required'}
      </Button>
      {error ? (
        <p className="rounded-lg border border-red-300/15 bg-red-300/8 p-2 text-red-100">{error}</p>
      ) : null}
    </div>
  );
}
