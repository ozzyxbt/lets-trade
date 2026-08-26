import { describe, expect, it } from 'vitest';

import {
  authenticatedDocumentFromTrustedDocumentId,
  sameAuthenticatedDocument,
} from '../../src/bridge/authenticated-document';

describe('background-authenticated document identity', () => {
  it('survives an MV3 worker/channel restart for the same trusted Chrome document', () => {
    const beforeRestart = authenticatedDocumentFromTrustedDocumentId('chrome-document-a');
    const afterRestart = authenticatedDocumentFromTrustedDocumentId('chrome-document-a');
    expect(afterRestart).toEqual(beforeRestart);
    expect(sameAuthenticatedDocument(beforeRestart, afterRestart)).toBe(true);
  });

  it('changes on a real same-route reload and rejects a missing document id', () => {
    const first = authenticatedDocumentFromTrustedDocumentId('chrome-document-a');
    const reloaded = authenticatedDocumentFromTrustedDocumentId('chrome-document-b');
    expect(sameAuthenticatedDocument(first, reloaded)).toBe(false);
    expect(() => authenticatedDocumentFromTrustedDocumentId('')).toThrow();
  });
});
