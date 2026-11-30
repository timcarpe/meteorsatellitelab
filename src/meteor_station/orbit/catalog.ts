/** Offline-first orbital catalogue; element epoch determines prediction freshness. */
import bundled from '@meteor/data/orbits.json';
import { readOrbit, type Orbit } from '@meteor/orbit/propagation';
import { StationError } from '@meteor/core/errors';

export interface OrbitSnapshot {
  readonly schemaVersion: 1;
  readonly fetchedAt: string;
  readonly source: string;
  readonly records: readonly unknown[];
}
export function parseSnapshot(value: unknown): OrbitSnapshot {
  const data = value as Partial<OrbitSnapshot> | null;
  if (
    !data ||
    data.schemaVersion !== 1 ||
    !Array.isArray(data.records) ||
    data.records.length !== 2 ||
    typeof data.source !== 'string' ||
    typeof data.fetchedAt !== 'string' ||
    !Number.isFinite(Date.parse(data.fetchedAt))
  ) {
    throw new StationError(
      'This orbit file must contain both Meteor satellites and its source date.',
    );
  }
  const orbits = data.records.map(readOrbit);
  if (new Set(orbits.map((orbit) => orbit.norad)).size !== 2) {
    throw new StationError('The orbit file contains a duplicate satellite.');
  }
  return Object.freeze({
    schemaVersion: 1,
    fetchedAt: data.fetchedAt,
    source: data.source,
    records: data.records,
  });
}
export function initialSnapshot(): OrbitSnapshot {
  try {
    const saved = localStorage.getItem('meteor.orbits.v1');
    if (saved) {
      const candidate = parseSnapshot(JSON.parse(saved));
      if (Date.parse(candidate.fetchedAt) > Date.parse(bundled.fetchedAt))
        return candidate;
    }
  } catch {
    /* Corrupt or unavailable local storage cannot disable the station. */
  }
  return parseSnapshot(bundled);
}
export function snapshotOrbits(snapshot: OrbitSnapshot): Orbit[] {
  return snapshot.records.map(readOrbit);
}
/** Elements this old are refetched from CelesTrak if the station's API is behind. */
const STALE_MS = 2 * 86400000;
/** CelesTrak asks clients not to download the same data more than every 2 hours. */
const DIRECT_INTERVAL_MS = 2 * 3600000;
const DIRECT_KEY = 'meteor.orbits.direct-at';

/** Newest element epoch in a snapshot, in milliseconds. */
export function newestEpoch(snapshot: OrbitSnapshot): number {
  return Math.max(...snapshotOrbits(snapshot).map((orbit) => orbit.epoch));
}

async function fromStationApi(): Promise<OrbitSnapshot | null> {
  const hostedApi = import.meta.env.VITE_ORBIT_API as string | undefined;
  const url = location.protocol === 'file:' ? hostedApi : '/api/orbits';
  if (!url) return null;
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok)
    throw new StationError(`The orbit service returned ${response.status}.`);
  return parseSnapshot(await response.json());
}

/** Fetch straight from CelesTrak (it allows browser requests), at most every 2 hours. */
async function fromCelestrak(now: number): Promise<OrbitSnapshot | null> {
  try {
    const last = Number(localStorage.getItem(DIRECT_KEY) ?? 0);
    if (now - last < DIRECT_INTERVAL_MS) return null;
    localStorage.setItem(DIRECT_KEY, String(now));
  } catch {
    /* Without storage, still allow one attempt per page load. */
  }
  const response = await fetch(bundled.source, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new StationError(`CelesTrak returned ${response.status}.`);
  const values: unknown = await response.json();
  const records = Array.isArray(values)
    ? values.filter((record) => [57166, 59051].includes(record?.NORAD_CAT_ID))
    : [];
  return parseSnapshot({
    schemaVersion: 1,
    source: bundled.source,
    fetchedAt: new Date(now).toISOString(),
    records,
  });
}

/**
 * Refresh orbital elements: the station API first, then CelesTrak directly when the
 * API fails or still serves old elements. Keeps whichever elements are newest, so a
 * stale answer never replaces newer data already on this device.
 */
export async function refreshSnapshot(
  current: OrbitSnapshot = initialSnapshot(),
  now = Date.now(),
): Promise<OrbitSnapshot> {
  const candidates: OrbitSnapshot[] = [current];
  const failures: unknown[] = [];
  try {
    const api = await fromStationApi();
    if (api) candidates.push(api);
  } catch (error) {
    failures.push(error);
  }
  const best = () =>
    candidates.reduce((a, b) => (newestEpoch(b) > newestEpoch(a) ? b : a));
  if (now - newestEpoch(best()) > STALE_MS) {
    try {
      const direct = await fromCelestrak(now);
      if (direct) candidates.push(direct);
    } catch (error) {
      failures.push(error);
    }
  }
  const result = best();
  if (result === current && candidates.length === 1)
    throw new StationError(
      failures.length
        ? 'Orbit refresh is temporarily unavailable. The saved elements are still available.'
        : 'This downloaded copy is using its saved orbit data. Import an updated orbit file or visit the hosted station to refresh.',
    );
  if (result !== current) {
    try {
      localStorage.setItem('meteor.orbits.v1', JSON.stringify(result));
    } catch {
      /* Optional cache. */
    }
  }
  return result;
}
