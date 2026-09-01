import { describe, expect, it } from 'vitest';

import {
  assertTrustedSignerOriginIsolated,
  trustedSignerExternallyConnectableMatch,
} from '../../src/bridge/trusted-signer-origin';

describe('trusted signer manifest origin', () => {
  it('keeps externally_connectable absent by default', () => {
    expect(trustedSignerExternallyConnectableMatch(undefined)).toBeNull();
    expect(trustedSignerExternallyConnectableMatch('')).toBeNull();
  });

  it('emits one exact HTTPS-origin match only', () => {
    expect(trustedSignerExternallyConnectableMatch('https://signer.desk.example')).toBe(
      'https://signer.desk.example/*',
    );
    for (const origin of [
      'http://signer.desk.example',
      'http://127.0.0.1:4173',
      'https://signer.desk.example/path',
      'https://signer.desk.example?request=leak',
      'https://*',
      'https://*.desk.example',
      'https://foo*bar.desk.example',
      'https://%2A',
      'https://collectorcrypt.com',
      'https://phygitals.com',
      'not-a-url',
    ]) {
      expect(() => trustedSignerExternallyConnectableMatch(origin)).toThrow();
    }
  });

  it('forbids sharing the API or RPC trust origin', () => {
    const match = trustedSignerExternallyConnectableMatch('https://signer.desk.example');
    expect(() =>
      assertTrustedSignerOriginIsolated(match, [
        'https://api.desk.example/*',
        'https://signer.desk.example/*',
      ]),
    ).toThrow(/isolated/u);
    expect(() =>
      assertTrustedSignerOriginIsolated(match, ['https://api.desk.example/*']),
    ).not.toThrow();
  });
});
