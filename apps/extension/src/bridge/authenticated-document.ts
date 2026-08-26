import { z } from 'zod';

/**
 * Background-captured document identity. It is never accepted from a sidepanel
 * command. It is stable when an MV3 worker reinitializes the same Chrome
 * document and changes only when Chrome supplies a different documentId (for
 * example, on a same-URL reload). The route-watcher channel is deliberately
 * separate and may rotate on worker restart.
 */
export const AuthenticatedDocumentBindingSchema = z
  .object({
    documentId: z.string().min(1).max(256),
    documentEpoch: z.string().min(1).max(256),
  })
  .strict()
  .refine((value) => value.documentEpoch === value.documentId, {
    message: 'Authenticated document epoch must derive from the trusted Chrome document id.',
  });

export type AuthenticatedDocumentBinding = z.infer<typeof AuthenticatedDocumentBindingSchema>;

export function authenticatedDocumentFromTrustedDocumentId(
  documentId: string,
): AuthenticatedDocumentBinding {
  return AuthenticatedDocumentBindingSchema.parse({
    documentId,
    documentEpoch: documentId,
  });
}

export function sameAuthenticatedDocument(
  left: AuthenticatedDocumentBinding,
  right: AuthenticatedDocumentBinding,
): boolean {
  const parsedLeft = AuthenticatedDocumentBindingSchema.parse(left);
  const parsedRight = AuthenticatedDocumentBindingSchema.parse(right);
  return (
    parsedLeft.documentId === parsedRight.documentId &&
    parsedLeft.documentEpoch === parsedRight.documentEpoch
  );
}
