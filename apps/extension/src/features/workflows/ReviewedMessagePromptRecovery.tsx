import { useEffect, useState } from 'react';
import { z } from 'zod';

import {
  ReviewedApiIntentSigningCommandSchema,
  ReviewedOfferSigningCommandSchema,
} from '../../bridge/reviewed-message-signing';
import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';

const ReviewedMessageSchema = z.union([
  ReviewedOfferSigningCommandSchema,
  ReviewedApiIntentSigningCommandSchema,
]);
const InterruptedPromptSchema = z
  .object({
    signingId: z.string(),
    reviewedMessage: ReviewedMessageSchema,
    requestedAtMs: z.number().int().nonnegative(),
    trustedSignerHandoffPhase: z
      .enum(['issued', 'launch_attempted', 'consumed_pending_ack', 'cancelled_pending_ack'])
      .nullable(),
  })
  .strict();
const ErrorResponseSchema = z
  .object({
    ok: z.literal(false),
    error: z.object({ code: z.string(), message: z.string() }).passthrough(),
  })
  .passthrough();
const ListResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      result: z.object({ prompts: z.array(InterruptedPromptSchema) }).strict(),
    })
    .strict(),
  ErrorResponseSchema,
]);
const AcknowledgeResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      result: z.object({ signingId: z.string(), acknowledged: z.literal(true) }).strict(),
    })
    .strict(),
  ErrorResponseSchema,
]);
const RecoveryResponseSchema = z.union([
  z.object({ ok: z.literal(true), result: z.object({}).passthrough() }).passthrough(),
  ErrorResponseSchema,
]);

export type InterruptedMessagePromptView = z.infer<typeof InterruptedPromptSchema>;

function responseError(response: z.infer<typeof ErrorResponseSchema>): Error {
  return new Error(`${response.error.code}: ${response.error.message}`);
}

export async function listInterruptedReviewedMessagePrompts(): Promise<
  readonly InterruptedMessagePromptView[]
> {
  const response = ListResponseSchema.parse(
    await chrome.runtime.sendMessage({ type: 'LIST_INTERRUPTED_REVIEWED_MESSAGE_PROMPTS' }),
  );
  if (!response.ok) throw responseError(response);
  return response.result.prompts;
}

export async function acknowledgeInterruptedReviewedMessagePrompt(
  prompt: InterruptedMessagePromptView,
): Promise<void> {
  const response = AcknowledgeResponseSchema.parse(
    await chrome.runtime.sendMessage({
      type: 'ACKNOWLEDGE_INTERRUPTED_REVIEWED_MESSAGE_PROMPT',
      reviewedMessage: prompt.reviewedMessage,
    }),
  );
  if (!response.ok) throw responseError(response);
  if (response.result.signingId !== prompt.signingId) {
    throw new Error('Acknowledged reviewed-message prompt identity changed.');
  }
}

export async function recoverTrustedSignerReviewedMessagePrompt(
  prompt: InterruptedMessagePromptView,
): Promise<void> {
  if (prompt.trustedSignerHandoffPhase === null || prompt.trustedSignerHandoffPhase === 'issued') {
    throw new Error('This signer request has no launched result to recover.');
  }
  const response = RecoveryResponseSchema.parse(
    await chrome.runtime.sendMessage(prompt.reviewedMessage),
  );
  if (response.ok) return;

  // A terminal signer cancellation removes the exact old workflow and returns
  // a structured refusal. Re-list before deciding whether the refusal is a
  // completed cancellation or a retryable recovery failure.
  const remaining = await listInterruptedReviewedMessagePrompts();
  if (!remaining.some((candidate) => candidate.signingId === prompt.signingId)) return;
  throw responseError(response);
}

function promptLabel(prompt: InterruptedMessagePromptView): string {
  if (prompt.reviewedMessage.type === 'SIGN_REVIEWED_OFFER') return 'canonical offer signature';
  return `${prompt.reviewedMessage.intent.action.replaceAll('_', ' ')} signature`;
}

/**
 * Visible MV3 crash recovery. ACK only clears the exact persisted prompt claim;
 * it never invokes a wallet and never continues signing automatically.
 */
export function ReviewedMessagePromptRecovery({ contextKey }: { contextKey: string }) {
  const [prompts, setPrompts] = useState<readonly InterruptedMessagePromptView[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setPrompts([]);
    setError(null);
    void listInterruptedReviewedMessagePrompts().then(
      (next) => {
        if (active) setPrompts(next);
      },
      (cause: unknown) => {
        if (active) {
          setError(
            cause instanceof Error ? cause.message : 'Interrupted prompt recovery is unavailable.',
          );
        }
      },
    );
    return () => {
      active = false;
    };
  }, [contextKey]);

  if (prompts.length === 0 && error === null) return null;
  return (
    <Card className="space-y-3 border-amber-300/20" data-testid="message-prompt-recovery">
      <div>
        <p className="text-sm font-semibold text-amber-100">Signer recovery</p>
        <p className="mt-1 text-xs leading-relaxed text-slate-400">
          Checking pulls only the exact persisted signer outcome and never opens another prompt.
          Abandoning discards only that old attempt; neither action publishes, sends, or signs by
          itself.
        </p>
      </div>
      {error ? <p className="text-xs text-red-200">{error}</p> : null}
      {prompts.map((prompt) => (
        <div key={prompt.signingId} className="space-y-2 rounded-xl border border-white/8 p-3">
          <p className="text-xs text-slate-300">
            {prompt.trustedSignerHandoffPhase === null ? 'Interrupted' : 'Trusted signer'}{' '}
            {promptLabel(prompt)}
          </p>
          <p className="break-all font-mono text-[11px] text-slate-500">{prompt.signingId}</p>
          {prompt.trustedSignerHandoffPhase !== null &&
          prompt.trustedSignerHandoffPhase !== 'issued' ? (
            <Button
              className="w-full"
              variant="secondary"
              disabled={busyId !== null}
              onClick={() => {
                setBusyId(prompt.signingId);
                setError(null);
                void recoverTrustedSignerReviewedMessagePrompt(prompt).then(
                  () => {
                    setPrompts((current) =>
                      current.filter((candidate) => candidate.signingId !== prompt.signingId),
                    );
                    setBusyId(null);
                  },
                  (cause: unknown) => {
                    setError(
                      cause instanceof Error ? cause.message : 'Signer recovery failed closed.',
                    );
                    setBusyId(null);
                  },
                );
              }}
            >
              {busyId === prompt.signingId
                ? 'Checking exact signer result…'
                : 'Check signer result (no new prompt)'}
            </Button>
          ) : null}
          {prompt.trustedSignerHandoffPhase !== 'consumed_pending_ack' ? (
            <Button
              className="w-full"
              variant="secondary"
              disabled={busyId !== null}
              onClick={() => {
                setBusyId(prompt.signingId);
                setError(null);
                void acknowledgeInterruptedReviewedMessagePrompt(prompt).then(
                  () => {
                    setPrompts((current) =>
                      current.filter((candidate) => candidate.signingId !== prompt.signingId),
                    );
                    setBusyId(null);
                  },
                  (cause: unknown) => {
                    setError(
                      cause instanceof Error ? cause.message : 'Prompt acknowledgement failed.',
                    );
                    setBusyId(null);
                  },
                );
              }}
            >
              {busyId === prompt.signingId
                ? 'Acknowledging exact attempt…'
                : prompt.trustedSignerHandoffPhase === null
                  ? 'Acknowledge and return to review'
                  : 'Abandon signer attempt and rebuild'}
            </Button>
          ) : null}
        </div>
      ))}
      {prompts.length > 0 ? (
        <p className="text-[11px] leading-relaxed text-slate-500">
          To sign later, return to the exact reviewed action and click its separate Sign button.
        </p>
      ) : null}
    </Card>
  );
}
