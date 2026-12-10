/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isWorkerServed, loadServerContent, serverIdentity } from '../src/sync/client';
import { WORKER_SYNC_META_TAG, injectWorkerSyncMarker } from '../src/sync/workerMarker';
import type { Collection } from '../src/core/collection';

function jsonResponse(body: unknown, status = 200, contentType = 'application/json') {
  return {
    type: 'basic',
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    json: async () => body,
  } as unknown as Response;
}

afterEach(() => {
  document.head.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('isWorkerServed', () => {
  it('is false when the Worker marker meta tag is absent (static hosting)', () => {
    expect(isWorkerServed()).toBe(false);
  });

  it('is true when the Worker marker meta tag is present', () => {
    document.head.innerHTML = WORKER_SYNC_META_TAG;
    expect(isWorkerServed()).toBe(true);
  });
});

describe('serverIdentity', () => {
  it('returns null without fetching when the Worker marker is absent', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(serverIdentity()).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches /api/me and returns the identity when the Worker marker is present', async () => {
    document.head.innerHTML = WORKER_SYNC_META_TAG;
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ email: 'a@b.c' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(serverIdentity()).resolves.toEqual({ email: 'a@b.c' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/me');
  });

  it('returns null when the served /api/me endpoint is missing', async () => {
    document.head.innerHTML = WORKER_SYNC_META_TAG;
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ error: 'not found' }, 404));
    vi.stubGlobal('fetch', fetchMock);
    await expect(serverIdentity()).resolves.toBeNull();
  });

  it('returns null for a non-JSON /api/me response', async () => {
    document.head.innerHTML = WORKER_SYNC_META_TAG;
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse('<html/>', 200, 'text/html'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(serverIdentity()).resolves.toBeNull();
  });
});

describe('loadServerContent', () => {
  it('throws without fetching when the Worker marker is absent', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(loadServerContent({} as unknown as Collection)).rejects.toThrow('Cloudflare Worker');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('injectWorkerSyncMarker', () => {
  it('inserts the marker before </head>', () => {
    const html = '<!doctype html><html><head><title>x</title></head><body></body></html>';
    const out = injectWorkerSyncMarker(html);
    expect(out).toBe('<!doctype html><html><head><title>x</title>' + WORKER_SYNC_META_TAG + '</head><body></body></html>');
  });

  it('inserts after <html> when there is no </head>, never before the doctype', () => {
    const html = '<!doctype html><html lang="en"><body>x</body></html>';
    expect(injectWorkerSyncMarker(html)).toBe('<!doctype html><html lang="en">' + WORKER_SYNC_META_TAG + '<body>x</body></html>');
  });

  it('prepends the marker to a bare fragment', () => {
    expect(injectWorkerSyncMarker('<p>hi</p>')).toBe(WORKER_SYNC_META_TAG + '<p>hi</p>');
  });

  it('is idempotent', () => {
    const once = injectWorkerSyncMarker('<html><head></head></html>');
    expect(injectWorkerSyncMarker(once)).toBe(once);
  });
});
