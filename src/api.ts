import type {
  ArchiveStats,
  ChannelDetailResponse,
  ChannelSummary,
  SearchResponse,
} from './types';

declare global {
  interface Window {
    /** Requests fired by the inline boot script in index.html before the bundle loads */
    __apiPrefetch?: Record<string, Promise<Response>>;
  }
}

/** Fresh network result; `changed` is false when it matches what onStale already showed */
export interface Fresh<T> {
  data: T;
  changed: boolean;
}

const API_CACHE_NAME = 'api-swr-v1';
const MAX_CACHED_CHANNEL_RESPONSES = 60;

/** Reuse the boot script's in-flight request once, so the first load never waits on the bundle */
function request(url: string): Promise<Response> {
  const prefetched = window.__apiPrefetch?.[url];
  if (prefetched) {
    delete window.__apiPrefetch![url];
    return prefetched.catch(() => fetch(url));
  }
  return fetch(url);
}

async function readResponseText(res: Response): Promise<string> {
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(
      (errBody as { error?: string }).error || `Request failed (${res.status})`
    );
  }
  return res.text();
}

async function fetchJson<T>(url: string): Promise<T> {
  return JSON.parse(await readResponseText(await request(url))) as T;
}

function openApiCache(): Promise<Cache | null> {
  if (typeof caches === 'undefined') return Promise.resolve(null);
  return caches.open(API_CACHE_NAME).catch(() => null);
}

async function readCachedText(url: string): Promise<string | null> {
  try {
    const cache = await openApiCache();
    const hit = await cache?.match(url);
    return hit ? await hit.text() : null;
  } catch {
    return null;
  }
}

async function writeCachedText(url: string, text: string): Promise<void> {
  try {
    const cache = await openApiCache();
    if (!cache) return;
    // Delete first so keys() order tracks recency for LRU pruning
    await cache.delete(url);
    await cache.put(
      url,
      new Response(text, { headers: { 'Content-Type': 'application/json' } })
    );
    if (!url.startsWith('/api/channel/')) return;
    const channelKeys = (await cache.keys()).filter((req) =>
      new URL(req.url).pathname.startsWith('/api/channel/')
    );
    const excess = channelKeys.length - MAX_CACHED_CHANNEL_RESPONSES;
    for (let i = 0; i < excess; i++) {
      await cache.delete(channelKeys[i]);
    }
  } catch {
    // Persisting is best-effort (private mode, quota, no Cache Storage)
  }
}

/**
 * Stale-while-revalidate: calls onStale with the last persisted response as soon
 * as it is read (only if the network hasn't answered yet), then resolves with the
 * network response, which is persisted for the next launch.
 */
async function fetchJsonSwr<T>(
  url: string,
  onStale?: (data: T) => void
): Promise<Fresh<T>> {
  let networkDone = false;
  let staleText: string | null = null;

  const network = request(url).then(readResponseText);

  if (onStale) {
    void readCachedText(url).then((text) => {
      if (!text || networkDone) return;
      try {
        const data = JSON.parse(text) as T;
        staleText = text;
        onStale(data);
      } catch {
        // Ignore a corrupt cache entry; the network result will replace it
      }
    });
  }

  let text: string;
  try {
    text = await network;
  } finally {
    networkDone = true;
  }
  void writeCachedText(url, text);
  return { data: JSON.parse(text) as T, changed: text !== staleText };
}

export function fetchStats(
  onStale?: (data: ArchiveStats) => void
): Promise<Fresh<ArchiveStats>> {
  return fetchJsonSwr<ArchiveStats>('/api/stats', onStale);
}

export async function fetchChannels(
  onStale?: (channels: ChannelSummary[]) => void
): Promise<Fresh<ChannelSummary[]>> {
  const res = await fetchJsonSwr<{ channels: ChannelSummary[] }>(
    '/api/channels',
    onStale && ((data) => onStale(data.channels))
  );
  return { data: res.data.channels, changed: res.changed };
}

function channelMessagesUrl(channelId: string, month?: string): string {
  return month
    ? `/api/channel/${encodeURIComponent(channelId)}/${encodeURIComponent(month)}`
    : `/api/channel/${encodeURIComponent(channelId)}`;
}

export function fetchChannelMessages(
  channelId: string,
  month?: string,
  onStale?: (data: ChannelDetailResponse) => void
): Promise<Fresh<ChannelDetailResponse>> {
  return fetchJsonSwr<ChannelDetailResponse>(
    channelMessagesUrl(channelId, month),
    onStale
  );
}

export function searchArchive(query: string): Promise<SearchResponse> {
  return fetchJson<SearchResponse>(
    `/api/search?q=${encodeURIComponent(query)}`
  );
}
