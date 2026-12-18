import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./video-cache', () => ({
  buildSegmentCacheKey: (url: string) => url,
  loadCacheSettings: () => ({ enabled: true, horizonSeconds: 300, maxBytesPerEpisode: 1_000_000, maxTotalBytes: 2_000_000 }),
  hasCachedSegment: vi.fn(async () => false),
  putCachedSegmentResilient: vi.fn(async () => 'ok'),
  enforceQuota: vi.fn(async () => 0),
  ensurePersistentStorage: vi.fn(async () => true),
}));

vi.mock('./m3u8-parse', () => ({
  parseM3u8Playlist: vi.fn(async () => ({
    segments: Array.from({ length: 100 }, (_, i) => ({ url: `https://cdn.example.com/${i + 1}.ts`, duration: 5 })),
    byterange: false,
    totalDuration: 500,
    mediaSequence: 0,
  })),
}));

import { computeWindow, VideoPrefetcher } from './video-prefetcher';
import { hasCachedSegment } from './video-cache';
import { parseM3u8Playlist } from './m3u8-parse';

describe('playback-priority prefetch', () => {
  const fetched: string[] = [];
  let prefetcher: VideoPrefetcher;

  beforeEach(() => {
    fetched.length = 0;
    vi.mocked(hasCachedSegment).mockReset().mockResolvedValue(false);
    vi.mocked(parseM3u8Playlist).mockClear();
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      return new Response(new Uint8Array([1]), { status: 200 });
    }));
    prefetcher = new VideoPrefetcher();
  });

  afterEach(() => {
    prefetcher.stop();
    vi.unstubAllGlobals();
  });

  it('does not prefetch segments reserved for the foreground player', async () => {
    prefetcher.ensure({
      m3u8Url: 'https://cdn.example.com/index.m3u8',
      currentTime: 0,
      episodeKey: 'test:1:0',
      horizonSeconds: 300,
      startAfterSeconds: 150,
      concurrency: 1,
    });
    await vi.waitFor(() => expect(prefetcher.getStats().state).toBe('done'));
    expect(fetched.length).toBeGreaterThan(0);
    expect(fetched[0]).toBe('https://cdn.example.com/30.ts');
    expect(fetched).not.toContain('https://cdn.example.com/1.ts');
  });

  it('does not download fragments already present in the cache', async () => {
    vi.mocked(hasCachedSegment).mockImplementation(async (key) => /\/(1|2)\.ts$/.test(key));
    prefetcher.ensure({
      m3u8Url: 'https://cdn.example.com/index.m3u8',
      currentTime: 0,
      episodeKey: 'test:1:0',
      horizonSeconds: 60,
      concurrency: 1,
    });
    await vi.waitFor(() => expect(prefetcher.getStats().state).toBe('done'));
    expect(fetched).not.toContain('https://cdn.example.com/1.ts');
    expect(fetched).not.toContain('https://cdn.example.com/2.ts');
    expect(fetched).toContain('https://cdn.example.com/3.ts');
    expect(prefetcher.getStats().cached).toBe(prefetcher.getStats().total);
  });

  it('keeps an active window while the guarded playback position remains covered', async () => {
    let release: () => void = () => {};
    const pending = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(fetch).mockImplementation(async () => {
      await pending;
      return new Response(new Uint8Array([1]), { status: 200 });
    });
    const options = {
      m3u8Url: 'https://cdn.example.com/index.m3u8',
      currentTime: 0,
      episodeKey: 'test:1:0',
      horizonSeconds: 300,
      startAfterSeconds: 150,
      concurrency: 1,
    };
    prefetcher.ensure(options);
    await vi.waitFor(() => expect(prefetcher.getStats().state).toBe('running'));
    prefetcher.ensure({ ...options, currentTime: 20 });
    expect(parseM3u8Playlist).toHaveBeenCalledTimes(1);
    prefetcher.stop();
    release();
  });

  it('does not guess a foreground boundary when segment durations are unknown', () => {
    expect(computeWindow([0, 0, 0], 0, 300, 30, 150)).toEqual({ fromIdx: 0, toIdx: 0 });
    expect(computeWindow([0, 0, 0], 0, 0)).toEqual({ fromIdx: 0, toIdx: 3 });
  });
});
