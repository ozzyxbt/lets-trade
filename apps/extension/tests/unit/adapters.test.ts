import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import {
  collectorCryptAdapter,
  isSolanaPublicKey,
  phygitalsAdapter,
  settlementCapability,
} from '../../src/adapters';

function fixture(name: string, url: string): JSDOM {
  const path = fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
  return new JSDOM(readFileSync(path, 'utf8'), { url });
}

describe('Solana address syntax', () => {
  it('requires a base58 value that decodes to exactly 32 bytes', () => {
    expect(isSolanaPublicKey('49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197')).toBe(true);
    expect(isSolanaPublicKey('11111111111111111111111111111111')).toBe(true);
    expect(isSolanaPublicKey('not-a-mint')).toBe(false);
    expect(isSolanaPublicKey('1111111111111111111111111111111')).toBe(false);
  });
});

describe('Collector Crypt adapter', () => {
  it('resolves only the observed exact Solana asset route', async () => {
    const url = new URL(
      'https://collectorcrypt.com/assets/solana/49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197?utm_source=test',
    );
    const document = fixture('collector-valid.html', url.href).window.document;

    await expect(collectorCryptAdapter.detect({ url, document })).resolves.toMatchObject({
      kind: 'resolved',
      marketplace: 'collector_crypt',
      mintCandidate: '49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
      canonicalUrl:
        'https://collectorcrypt.com/assets/solana/49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
      confidence: 'high',
    });
  });

  it('fails closed for non-asset and malformed mint routes', async () => {
    const listingUrl = new URL('https://collectorcrypt.com/marketplace/cards');
    const listingDocument = new JSDOM('<!doctype html>', {
      url: listingUrl.href,
    }).window.document;
    await expect(
      collectorCryptAdapter.detect({ url: listingUrl, document: listingDocument }),
    ).resolves.toMatchObject({ kind: 'unsupported', reasonCode: 'NOT_ASSET_ROUTE' });

    const badUrl = new URL('https://collectorcrypt.com/assets/solana/not-a-mint');
    const badDocument = new JSDOM('<!doctype html>', { url: badUrl.href }).window.document;
    await expect(
      collectorCryptAdapter.detect({ url: badUrl, document: badDocument }),
    ).resolves.toMatchObject({ kind: 'unresolved', reasonCode: 'INVALID_ROUTE_MINT' });

    const encodedUrl = new URL(
      'https://collectorcrypt.com/assets/solana/%34%39DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
    );
    await expect(
      collectorCryptAdapter.detect({
        url: encodedUrl,
        document: new JSDOM('<!doctype html>').window.document,
      }),
    ).resolves.toMatchObject({
      kind: 'unresolved',
      reasonCode: 'NON_CANONICAL_ROUTE_MINT',
    });

    const wrongPort = new URL(
      'https://collectorcrypt.com:444/assets/solana/49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
    );
    await expect(
      collectorCryptAdapter.detect({
        url: wrongPort,
        document: new JSDOM('<!doctype html>').window.document,
      }),
    ).resolves.toMatchObject({ kind: 'unsupported', reasonCode: 'HOST_NOT_ALLOWLISTED' });
  });
});

describe('Phygitals adapter', () => {
  const pageUrl = 'https://www.phygitals.com/card/2024-pokemon-japanese-scarlet-hftbs7';

  it('correlates canonical slug with the exact Next hydration record', async () => {
    const dom = fixture('phygitals-valid.html', pageUrl);
    const result = await phygitalsAdapter.detect({
      url: new URL(pageUrl),
      document: dom.window.document,
    });

    expect(result).toMatchObject({
      kind: 'resolved',
      marketplace: 'phygitals',
      mintCandidate: '7LpmMMApfVmu75Egv7UcYteP7VJiYL3dzHNC9caWbpEK',
      marketplaceSlug: '2024-pokemon-japanese-scarlet-hftbs7',
      standardHint: 'core_nft',
      confidence: 'high',
    });
  });

  it('returns unresolved when two different addresses claim the same slug', async () => {
    const dom = fixture('phygitals-conflict.html', pageUrl);
    await expect(
      phygitalsAdapter.detect({ url: new URL(pageUrl), document: dom.window.document }),
    ).resolves.toMatchObject({
      kind: 'unresolved',
      reasonCode: 'CONFLICTING_MINT_CANDIDATES',
    });
  });

  it('fails closed for malformed hydration addresses', async () => {
    const dom = fixture('phygitals-malformed.html', pageUrl);
    await expect(
      phygitalsAdapter.detect({ url: new URL(pageUrl), document: dom.window.document }),
    ).resolves.toMatchObject({ kind: 'unresolved', reasonCode: 'MINT_NOT_FOUND' });
  });

  it('detects a historical compressed asset but keeps settlement disabled', async () => {
    const cnftUrl = 'https://www.phygitals.com/card/2023-rattata-151-19-254522';
    const dom = fixture('phygitals-cnft.html', cnftUrl);
    const result = await phygitalsAdapter.detect({
      url: new URL(cnftUrl),
      document: dom.window.document,
    });
    expect(result).toMatchObject({
      kind: 'resolved',
      mintCandidate: '8DdYQw3EqxdX5HAMuhH57tfko9jjL7bNYRx6xqh2RaHM',
      standardHint: 'cnft',
    });
    expect(settlementCapability('cnft')).toMatchObject({ selectable: false });
  });

  it('rejects missing hydration and canonical mismatches', async () => {
    const missing = new JSDOM(
      '<link rel="canonical" href="https://www.phygitals.com/card/right-slug">',
      { url: 'https://www.phygitals.com/card/right-slug' },
    );
    await expect(
      phygitalsAdapter.detect({
        url: new URL('https://www.phygitals.com/card/right-slug'),
        document: missing.window.document,
      }),
    ).resolves.toMatchObject({ kind: 'unresolved', reasonCode: 'HYDRATION_DATA_MISSING' });

    const mismatch = fixture('phygitals-valid.html', pageUrl);
    await expect(
      phygitalsAdapter.detect({
        url: new URL('https://www.phygitals.com/card/a-different-slug'),
        document: mismatch.window.document,
      }),
    ).resolves.toMatchObject({
      kind: 'unresolved',
      reasonCode: 'CANONICAL_ROUTE_MISMATCH',
    });
  });
});

describe('settlement capability', () => {
  it('detects but disables unsupported standards', () => {
    expect(settlementCapability('classic_nft')).toEqual({ selectable: true });
    expect(settlementCapability('core_nft')).toEqual({
      selectable: false,
      reason: 'METAPLEX_CORE_UNSUPPORTED',
    });
    expect(settlementCapability('cnft')).toEqual({
      selectable: false,
      reason: 'COMPRESSED_NFT_UNSUPPORTED',
    });
  });
});
