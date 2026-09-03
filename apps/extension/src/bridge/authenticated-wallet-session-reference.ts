import { SolanaAddressSchema } from '@desk/domain';
import { z } from 'zod';

import {
  AuthenticatedDocumentBindingSchema,
  sameAuthenticatedDocument,
  type AuthenticatedDocumentBinding,
} from './authenticated-document';
import {
  AuthenticatedWalletSessionIdSchema,
  type AuthenticatedWalletSessionPrelaunchSnapshot,
} from './authenticated-wallet-session';
import {
  sameWalletContextBinding,
  WalletContextBindingSchema,
  type WalletContextBinding,
} from './wallet-session';

const NonnegativeSafeIntegerSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const DocumentIdSchema = z.string().min(1).max(256);

/**
 * Minimal non-secret pointer retained with an outer transaction/message prompt
 * claim. Address, marketplace binding, and authenticated document are already
 * bound by the outer workflow digest and are reconstructed from that record.
 */
export const AuthenticatedWalletSessionReferenceSchema = z
  .object({
    confirmationId: AuthenticatedWalletSessionIdSchema,
    revision: z.literal(1),
    sidePanelDocumentId: DocumentIdSchema,
    prelaunchVerifiedAtMs: NonnegativeSafeIntegerSchema,
    sessionExpiresAtMs: NonnegativeSafeIntegerSchema,
  })
  .strict()
  .superRefine((reference, context) => {
    if (reference.prelaunchVerifiedAtMs >= reference.sessionExpiresAtMs) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['prelaunchVerifiedAtMs'],
        message: 'Wallet session prelaunch verification must precede session expiry',
      });
    }
  });

export type AuthenticatedWalletSessionReference = z.infer<
  typeof AuthenticatedWalletSessionReferenceSchema
>;

const PrelaunchSnapshotSchema = z
  .object({
    confirmationId: AuthenticatedWalletSessionIdSchema,
    revision: z.literal(1),
    address: SolanaAddressSchema,
    sidePanelDocumentId: DocumentIdSchema,
    binding: WalletContextBindingSchema,
    authenticatedDocument: AuthenticatedDocumentBindingSchema,
    prelaunchVerifiedAtMs: NonnegativeSafeIntegerSchema,
    sessionExpiresAtMs: NonnegativeSafeIntegerSchema,
  })
  .strict()
  .superRefine((snapshot, context) => {
    if (snapshot.prelaunchVerifiedAtMs >= snapshot.sessionExpiresAtMs) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['prelaunchVerifiedAtMs'],
        message: 'Wallet session prelaunch verification must precede session expiry',
      });
    }
  });

export class AuthenticatedWalletSessionReferenceError extends Error {
  constructor() {
    super('Authenticated wallet session reference is invalid');
    this.name = 'AuthenticatedWalletSessionReferenceError';
  }
}

function invalidReference(): never {
  throw new AuthenticatedWalletSessionReferenceError();
}

/**
 * Validates an active prelaunch snapshot against the exact outer workflow and
 * returns only the minimum non-secret fields that must survive worker restart.
 */
export function authenticatedWalletSessionReferenceFromSnapshot(input: {
  session: AuthenticatedWalletSessionPrelaunchSnapshot;
  expectedAddress: string;
  binding: WalletContextBinding;
  authenticatedDocument: AuthenticatedDocumentBinding;
  nowMs: number;
}): AuthenticatedWalletSessionReference {
  const session = PrelaunchSnapshotSchema.safeParse(input?.session);
  const expectedAddress = SolanaAddressSchema.safeParse(input?.expectedAddress);
  const binding = WalletContextBindingSchema.safeParse(input?.binding);
  const authenticatedDocument = AuthenticatedDocumentBindingSchema.safeParse(
    input?.authenticatedDocument,
  );
  const nowMs = NonnegativeSafeIntegerSchema.safeParse(input?.nowMs);
  if (
    !session.success ||
    !expectedAddress.success ||
    !binding.success ||
    !authenticatedDocument.success ||
    !nowMs.success ||
    session.data.prelaunchVerifiedAtMs > nowMs.data ||
    session.data.prelaunchVerifiedAtMs >= session.data.sessionExpiresAtMs ||
    nowMs.data >= session.data.sessionExpiresAtMs ||
    session.data.address !== expectedAddress.data ||
    !sameWalletContextBinding(session.data.binding, binding.data) ||
    !sameAuthenticatedDocument(session.data.authenticatedDocument, authenticatedDocument.data)
  ) {
    return invalidReference();
  }
  return Object.freeze(
    AuthenticatedWalletSessionReferenceSchema.parse({
      confirmationId: session.data.confirmationId,
      revision: session.data.revision,
      sidePanelDocumentId: session.data.sidePanelDocumentId,
      prelaunchVerifiedAtMs: session.data.prelaunchVerifiedAtMs,
      sessionExpiresAtMs: session.data.sessionExpiresAtMs,
    }),
  );
}

/** Rebuilds the exact prelaunch snapshot from one digest-bound outer record. */
export function authenticatedWalletSessionSnapshotFromReference(input: {
  reference: AuthenticatedWalletSessionReference;
  address: string;
  binding: WalletContextBinding;
  authenticatedDocument: AuthenticatedDocumentBinding;
}): AuthenticatedWalletSessionPrelaunchSnapshot {
  const reference = AuthenticatedWalletSessionReferenceSchema.safeParse(input?.reference);
  const address = SolanaAddressSchema.safeParse(input?.address);
  const binding = WalletContextBindingSchema.safeParse(input?.binding);
  const authenticatedDocument = AuthenticatedDocumentBindingSchema.safeParse(
    input?.authenticatedDocument,
  );
  if (
    !reference.success ||
    !address.success ||
    !binding.success ||
    !authenticatedDocument.success
  ) {
    return invalidReference();
  }
  return Object.freeze({
    confirmationId: reference.data.confirmationId,
    revision: reference.data.revision,
    address: address.data,
    sidePanelDocumentId: reference.data.sidePanelDocumentId,
    binding: Object.freeze(binding.data),
    authenticatedDocument: Object.freeze(authenticatedDocument.data),
    prelaunchVerifiedAtMs: reference.data.prelaunchVerifiedAtMs,
    sessionExpiresAtMs: reference.data.sessionExpiresAtMs,
  });
}
