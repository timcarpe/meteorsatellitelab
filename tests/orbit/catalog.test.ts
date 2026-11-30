import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { newestEpoch, parseSnapshot, refreshSnapshot } from '@meteor/orbit/catalog';
import data from '../../src/meteor_station/data/orbits.json';

const DAY = 86400000;
const bundledEpoch = newestEpoch(parseSnapshot(data));
/** The bundled catalogue with every element epoch moved by `days`. */
function shifted(days: number) {
  return parseSnapshot({
    ...data,
    fetchedAt: new Date(Date.parse(data.fetchedAt) + days * DAY).toISOString(),
    records: data.records.map((record) => ({
      ...record,
      EPOCH: new Date(Date.parse(`${record.EPOCH}Z`) + days * DAY)
        .toISOString()
        .replace('Z', ''),
    })),
  });
}
const json = (value: unknown) => new Response(JSON.stringify(value));
let store: Record<string, string>;

beforeEach(() => {
  store = {};
  vi.stubGlobal('location', { protocol: 'https:' });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => (store[key] = value),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('Orbit refresh', () => {
  test('keeps newer elements on the device when the station API is behind', async () => {
    // Arrange: the API serves the old bundled catalogue; the device has newer data.
    const current = shifted(30);
    const fetch = vi.fn().mockResolvedValue(json(data));
    vi.stubGlobal('fetch', fetch);
    // Act
    const result = await refreshSnapshot(current, newestEpoch(current) + DAY);
    // Assert: no downgrade, nothing overwritten, and no need to ask CelesTrak.
    expect(result).toBe(current);
    expect(store['meteor.orbits.v1']).toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
  });
  test('fetches CelesTrak directly when the API serves old elements', async () => {
    // Arrange: 33 days after the bundled epoch, like the live failure on 30 Nov.
    const now = bundledEpoch + 33 * DAY;
    const fresh = shifted(33);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json(data))
      .mockResolvedValueOnce(json([{ NORAD_CAT_ID: 25338 }, ...fresh.records]));
    vi.stubGlobal('fetch', fetch);
    // Act
    const result = await refreshSnapshot(parseSnapshot(data), now);
    // Assert
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[1]![0])).toContain('celestrak.org');
    expect(newestEpoch(result)).toBe(newestEpoch(fresh));
    expect(JSON.parse(store['meteor.orbits.v1']!).records).toHaveLength(2);
  });
  test('asks CelesTrak directly at most once every two hours', async () => {
    // Arrange
    const now = bundledEpoch + 33 * DAY;
    const fetch = vi.fn().mockImplementation(async () => json(data));
    vi.stubGlobal('fetch', fetch);
    // Act
    await refreshSnapshot(parseSnapshot(data), now).catch(() => {});
    await refreshSnapshot(parseSnapshot(data), now + 3600000).catch(() => {});
    await refreshSnapshot(parseSnapshot(data), now + 2 * 3600000 + 1).catch(() => {});
    // Assert: API each time; CelesTrak only on the first and third calls.
    const direct = fetch.mock.calls.filter(([url]) =>
      String(url).includes('celestrak'),
    );
    expect(direct).toHaveLength(2);
  });
  test('reports a failure only when no source answered', async () => {
    // Arrange
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('', { status: 503 })),
    );
    // Act / Assert
    await expect(
      refreshSnapshot(parseSnapshot(data), bundledEpoch + 33 * DAY),
    ).rejects.toThrow('temporarily unavailable');
  });
});
