import { afterEach, describe, expect, test, vi } from 'vitest';
import data from '../../src/meteor_station/data/orbits.json';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
describe('Shared orbit endpoint', () => {
  test('coalesces concurrent requests and rejects writes', async () => {
    // Arrange
    vi.resetModules();
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(data.records)));
    vi.stubGlobal('fetch', fetch);
    const { handleOrbitRequest } = await import('@meteor/server/orbits');
    // Act
    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        handleOrbitRequest(new Request('https://station.test/api/orbits')),
      ),
    );
    const bodies = await Promise.all(responses.map((response) => response.json()));
    const rejected = await handleOrbitRequest(
      new Request('https://station.test/api/orbits', { method: 'POST' }),
    );
    const head = await handleOrbitRequest(
      new Request('https://station.test/api/orbits', { method: 'HEAD' }),
    );
    // Assert
    expect(fetch).toHaveBeenCalledOnce();
    expect(bodies.every((value) => value.records.length === 2)).toBe(true);
    expect(responses[0]!.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(rejected.status).toBe(405);
    expect(await head.text()).toBe('');
  });
  test('preserves the original date and backs off after an upstream failure', async () => {
    // Arrange
    vi.resetModules();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetch = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetch);
    const { handleOrbitRequest } = await import('@meteor/server/orbits');
    // Act
    const response = await handleOrbitRequest(
      new Request('https://station.test/api/orbits'),
    );
    await handleOrbitRequest(new Request('https://station.test/api/orbits'));
    // Assert
    expect((await response.json()).fetchedAt).toBe(data.fetchedAt);
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe('Shared orbit endpoint caching', () => {
  const ok = () => new Response(JSON.stringify(data.records));
  test('caches a fallback only briefly and retries after five minutes', async () => {
    // Arrange
    vi.resetModules();
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValue(ok());
    vi.stubGlobal('fetch', fetch);
    const { handleOrbitRequest } = await import('@meteor/server/orbits');
    const get = () =>
      handleOrbitRequest(new Request('https://station.test/api/orbits'));
    // Act
    const fallback = await get();
    vi.advanceTimersByTime(4 * 60000);
    await get();
    vi.advanceTimersByTime(60000 + 1);
    const recovered = await get();
    vi.useRealTimers();
    // Assert
    expect(fallback.headers.get('X-Orbit-Status')).toBe('fallback');
    expect(fallback.headers.get('Cache-Control')).toBe('no-store');
    expect(fallback.headers.get('Vercel-CDN-Cache-Control')).toBe(
      'public, s-maxage=60',
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(recovered.headers.get('X-Orbit-Status')).toBe('fresh');
    expect(recovered.headers.get('Vercel-CDN-Cache-Control')).toContain(
      's-maxage=7200',
    );
    expect((await recovered.json()).fetchedAt).not.toBe(data.fetchedAt);
  });
  test('keeps serving the last good catalogue when a later refresh fails', async () => {
    // Arrange
    vi.resetModules();
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(ok())
      .mockRejectedValue(new Error('down'));
    vi.stubGlobal('fetch', fetch);
    const { handleOrbitRequest } = await import('@meteor/server/orbits');
    const get = () =>
      handleOrbitRequest(new Request('https://station.test/api/orbits'));
    // Act
    const first = await (await get()).json();
    vi.advanceTimersByTime(2 * 3600000 + 1);
    const later = await get();
    vi.useRealTimers();
    // Assert
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(later.headers.get('X-Orbit-Status')).toBe('fresh');
    expect((await later.json()).fetchedAt).toBe(first.fetchedAt);
  });
});
