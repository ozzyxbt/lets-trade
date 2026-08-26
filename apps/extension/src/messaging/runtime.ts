import { z } from 'zod';

import { isSolanaPublicKey } from '../adapters/base58';
import { ReviewedTransactionCommandSchema } from '../bridge/reviewed-signing';
import {
  ReviewedApiIntentSigningCommandSchema,
  ReviewedOfferSigningCommandSchema,
} from '../bridge/reviewed-message-signing';

const MarketplaceSchema = z.enum(['collector_crypt', 'phygitals']);
const StandardHintSchema = z.enum([
  'classic_nft',
  'token_2022_nft',
  'pnft',
  'cnft',
  'core_nft',
  'unknown',
]);
const EvidenceSourceSchema = z.enum([
  'route_mint',
  'structured_mint',
  'hydration_asset',
  'resolver_api',
  'canonical_slug',
]);
const EvidenceSchema = z
  .object({ source: EvidenceSourceSchema, redactedValue: z.string().max(100) })
  .strict();

export const ContentInitMessageSchema = z
  .object({
    type: z.literal('CONTENT_INIT'),
    origin: z.string().url(),
    href: z.string().url(),
  })
  .strict();

export const ContentInitResponseSchema = z
  .object({
    ok: z.literal(true),
    channelId: z.string().regex(/^[0-9a-f]{64}$/),
    expectedOrigin: z.string().url(),
  })
  .strict();

export const PageAssetCandidateMessageSchema = z
  .object({
    type: z.literal('PAGE_ASSET_CANDIDATE'),
    channelId: z.string().regex(/^[0-9a-f]{64}$/),
    routeKey: z.string().min(1).max(2048),
    candidate: z
      .object({
        marketplace: MarketplaceSchema,
        canonicalUrl: z.string().url(),
        mint: z.string().min(32).max(44),
        standardHint: StandardHintSchema,
        confidence: z.literal('high'),
        evidence: z.array(EvidenceSchema).min(1).max(8),
      })
      .strict(),
  })
  .strict();

export const PageAssetUnresolvedMessageSchema = z
  .object({
    type: z.literal('PAGE_ASSET_UNRESOLVED'),
    channelId: z.string().regex(/^[0-9a-f]{64}$/),
    routeKey: z.string().min(1).max(2048),
    reasonCode: z.string().min(1).max(80),
  })
  .strict();

export const RouteSignalSchema = z
  .object({
    protocol: z.literal('desk-route-watcher'),
    version: z.literal(1),
    channelId: z.string().regex(/^[0-9a-f]{64}$/),
    href: z.string().url(),
  })
  .strict();

export const WalletOwnershipCheckSchema = z
  .object({
    type: z.literal('CHECK_ACTIVE_WALLET_OWNERSHIP'),
    address: z.string().refine(isSolanaPublicKey, 'Expected a 32-byte Solana public key'),
  })
  .strict();

const WorkflowIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);

export const PrepareReviewedTransactionWorkflowCommandSchema = z
  .object({
    type: z.literal('PREPARE_REVIEWED_TRANSACTION_WORKFLOW'),
    workflowId: WorkflowIdSchema,
    reviewedTransaction: ReviewedTransactionCommandSchema,
    lastValidBlockHeight: z.string().regex(/^(?:0|[1-9][0-9]*)$/),
    expiresAtMs: z.number().int().positive(),
    altLifecycleState: z.unknown().optional(),
  })
  .strict();

function workflowCommand<const Type extends string>(type: Type) {
  return z.object({ type: z.literal(type), workflowId: WorkflowIdSchema }).strict();
}

export const SimulateReviewedTransactionWorkflowCommandSchema = workflowCommand(
  'SIMULATE_REVIEWED_TRANSACTION_WORKFLOW',
);
export const SignReviewedTransactionWorkflowCommandSchema = workflowCommand(
  'SIGN_REVIEWED_TRANSACTION_WORKFLOW',
);
export const SendReviewedTransactionWorkflowCommandSchema = workflowCommand(
  'SEND_REVIEWED_TRANSACTION_WORKFLOW',
);
export const ObserveReviewedTransactionWorkflowCommandSchema = workflowCommand(
  'OBSERVE_REVIEWED_TRANSACTION_WORKFLOW',
);
export const GetReviewedTransactionWorkflowCommandSchema = workflowCommand(
  'GET_REVIEWED_TRANSACTION_WORKFLOW',
);
export const AcknowledgeInterruptedWalletPromptCommandSchema = workflowCommand(
  'ACKNOWLEDGE_INTERRUPTED_WALLET_PROMPT',
);
export const AbandonReviewedTransactionWorkflowCommandSchema = workflowCommand(
  'ABANDON_REVIEWED_TRANSACTION_WORKFLOW',
);
export const ListRecoverableReviewedTransactionWorkflowsCommandSchema = z
  .object({ type: z.literal('LIST_RECOVERABLE_REVIEWED_TRANSACTION_WORKFLOWS') })
  .strict();

export const AcknowledgeInterruptedReviewedMessagePromptCommandSchema = z
  .object({
    type: z.literal('ACKNOWLEDGE_INTERRUPTED_REVIEWED_MESSAGE_PROMPT'),
    reviewedMessage: z.union([
      ReviewedOfferSigningCommandSchema,
      ReviewedApiIntentSigningCommandSchema,
    ]),
  })
  .strict();

export const ListInterruptedReviewedMessagePromptsCommandSchema = z
  .object({ type: z.literal('LIST_INTERRUPTED_REVIEWED_MESSAGE_PROMPTS') })
  .strict();

export const RuntimeMessageSchema = z.union([
  ContentInitMessageSchema,
  PageAssetCandidateMessageSchema,
  PageAssetUnresolvedMessageSchema,
  WalletOwnershipCheckSchema,
  ReviewedOfferSigningCommandSchema,
  ReviewedApiIntentSigningCommandSchema,
  PrepareReviewedTransactionWorkflowCommandSchema,
  SimulateReviewedTransactionWorkflowCommandSchema,
  SignReviewedTransactionWorkflowCommandSchema,
  SendReviewedTransactionWorkflowCommandSchema,
  ObserveReviewedTransactionWorkflowCommandSchema,
  GetReviewedTransactionWorkflowCommandSchema,
  AcknowledgeInterruptedWalletPromptCommandSchema,
  AbandonReviewedTransactionWorkflowCommandSchema,
  ListRecoverableReviewedTransactionWorkflowsCommandSchema,
  AcknowledgeInterruptedReviewedMessagePromptCommandSchema,
  ListInterruptedReviewedMessagePromptsCommandSchema,
  z.object({ type: z.literal('GET_ACTIVE_TAB_CONTEXT') }).strict(),
]);

export type ContentInitResponse = z.infer<typeof ContentInitResponseSchema>;
export type PageAssetCandidateMessage = z.infer<typeof PageAssetCandidateMessageSchema>;
export type RuntimeMessage = z.infer<typeof RuntimeMessageSchema>;
