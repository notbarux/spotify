import { afterEach, test } from "node:test";
import { strict as assert } from "node:assert";
import { formatDate, formatDateTime } from "../src/date";
import { SpotifyApi, SpotifyApiRequestError } from "../src/spotify";
import {
  analyzePlaylistTracks,
  getOptimizerOperations,
  OptimizerPartialOperationError,
  recoverOptimizerOperation,
  replacePlaylistOccurrences,
  restorePlaylistReplacement,
} from "../src/optimizer";
import type { SpotifyPlaylistItem, SpotifyTrack } from "../src/types";

class MemoryStorage {
  private values = new Map<string, string>();
  get length(): number { return this.values.size; }
  clear(): void { this.values.clear(); }
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string): void { this.values.delete(key); }
  setItem(key: string, value: string): void { this.values.set(key, String(value)); }
}

const storage = new MemoryStorage();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: storage,
});
Object.defineProperty(globalThis, "indexedDB", {
  configurable: true,
  value: undefined,
});
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: { setTimeout },
});

const originalFetch = globalThis.fetch;

afterEach(() => {
  storage.clear();
  globalThis.fetch = originalFetch;
});

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function track(id: string, name = id): SpotifyTrack {
  return {
    id,
    uri: "spotify:track:" + id,
    type: "track",
    name,
    duration_ms: 180000,
    explicit: false,
    artists: [{ id: "artist-1", name: "Artist" }],
    album: { id: "album-" + id, name: "Album " + id, album_type: "single" },
  };
}

function createPlaylistApi(options: { loseFirstAddResponse?: boolean } = {}) {
  let snapshotNumber = 1;
  let snapshot = "snapshot-" + snapshotNumber;
  let entries = [track("a"), track("source"), track("source"), track("b")];
  const lookup = new Map<string, SpotifyTrack>(
    entries.map((item) => [item.uri, item] as const)
  );
  lookup.set(track("replacement").uri, track("replacement"));
  const addCalls: Array<{ uris: string[]; position: number }> = [];
  let removeCalls = 0;
  let loseFirstAddResponse = Boolean(options.loseFirstAddResponse);

  const api = {
    getPlaylistDetails: async () => ({ snapshot_id: snapshot }),
    getPlaylistItems: async () => entries.map((item) => ({ item })),
    addItemsAtPosition: async (
      _playlistId: string,
      uris: string[],
      position: number
    ) => {
      addCalls.push({ uris: [...uris], position });
      entries.splice(position, 0, ...uris.map((uri) => lookup.get(uri)!));
      snapshot = "snapshot-" + (++snapshotNumber);
      if (loseFirstAddResponse) {
        loseFirstAddResponse = false;
        throw new Error("Simulated network interruption after Spotify accepted the write");
      }
      return { snapshot_id: snapshot };
    },
    removePlaylistItems: async (
      _playlistId: string,
      uris: string[],
      expectedSnapshot: string
    ) => {
      assert.equal(expectedSnapshot, snapshot);
      removeCalls += 1;
      const remove = new Set(uris);
      entries = entries.filter((item) => !remove.has(item.uri));
      snapshot = "snapshot-" + (++snapshotNumber);
      return { snapshot_id: snapshot };
    },
    snapshot: () => snapshot,
    uris: () => entries.map((item) => item.uri),
    addCalls,
    loseNextAddResponse: () => {
      loseFirstAddResponse = true;
    },
    mutateExternally: () => {
      entries.push(track("external"));
      snapshot = "snapshot-" + (++snapshotNumber);
    },
    get removeCalls() { return removeCalls; },
  };

  return api;
}

function sourcePlaylist() {
  const snapshotId = "snapshot-1";
  return {
    playlist: { id: "playlist-1", name: "Test playlist", snapshot_id: snapshotId },
    snapshotId,
    canEdit: true,
    matches: [],
  };
}

test("Search caps pages, includes best_match, and marks incomplete result sets", async () => {
  const pageThree =
    "https://api.spotify.com/v1/search?q=test&type=track&limit=10&best_match=true&offset=20";
  const urls: URL[] = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    urls.push(url);
    const offset = Number(url.searchParams.get("offset") || "0");
    if (offset === 0) {
      return jsonResponse({
        tracks: {
          items: [track("page-1")],
          next: "https://api.spotify.com/v1/search?q=test&type=track&limit=10&best_match=true&offset=10",
        },
        best_match: { items: [track("best")] },
      });
    }
    return jsonResponse({
      tracks: { items: [track("page-2")], next: pageThree },
    });
  };

  const api = new SpotifyApi(async () => "token");
  api.setSearchRequestIntervalMs(0);
  const result = await api.searchTracks("test", 2);

  assert.equal(urls.length, 2);
  assert.equal(urls[0].searchParams.get("limit"), "10");
  assert.equal(urls[0].searchParams.get("best_match"), "true");
  assert.deepEqual(
    result.tracks.map((item) => item.id).sort(),
    ["best", "page-1", "page-2"]
  );
  assert.equal(result.pages, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.bestMatchIncluded, true);
});

test("playlist reads request 100 items per page", async () => {
  let requestedUrl = "";
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return jsonResponse({ items: [], next: null });
  };
  const api = new SpotifyApi(async () => "token");
  await api.getPlaylistItems("playlist-1");
  assert.match(requestedUrl, /limit=100/);
});

test("QUOTA_EXCEEDED is never retried and is exposed as a typed error", async () => {
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return jsonResponse(
      { error: { status: 429, message: "Too many requests", reason: "QUOTA_EXCEEDED" } },
      429,
      { "Retry-After": "7200" }
    );
  };
  const api = new SpotifyApi(async () => "token");
  api.setSearchRequestIntervalMs(0);

  await assert.rejects(
    api.searchTracks("test"),
    (error: unknown) =>
      error instanceof SpotifyApiRequestError &&
      error.isQuotaExceeded &&
      error.retryAfterSeconds === 7200
  );
  assert.equal(requests, 1);
  assert.equal(api.getRequestMetrics().quotaExceededResponses, 1);
});

test("a mutation 429 is not automatically replayed", async () => {
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return jsonResponse({ error: { status: 429, message: "Rate limited" } }, 429, {
      "Retry-After": "1",
    });
  };
  const api = new SpotifyApi(async () => "token");

  await assert.rejects(
    api.addItemsAtPosition("playlist-1", [track("a").uri], 0),
    (error: unknown) => error instanceof SpotifyApiRequestError && error.status === 429
  );
  assert.equal(requests, 1);
});

test("addItemsAtPosition rejects more than 100 URIs before sending a request", async () => {
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return jsonResponse({ snapshot_id: "snapshot" });
  };
  const api = new SpotifyApi(async () => "token");
  await assert.rejects(
    api.addItemsAtPosition("playlist-1", Array.from({ length: 101 }, (_, i) => track(String(i)).uri), 0),
    /da 1 a 100/
  );
  assert.equal(requests, 0);
});

test("analysis groups duplicate Spotify IDs and reports one finding per unique track", async () => {
  const api = {
    getRequestMetrics: () => ({
      totalRequests: 2,
      searchRequests: 2,
      rateLimitResponses: 0,
      quotaExceededResponses: 0,
      retries: 0,
    }),
    searchTracks: async () => ({
      tracks: [],
      pages: 1,
      truncated: false,
      bestMatchIncluded: false,
    }),
  } as unknown as SpotifyApi;

  const items: SpotifyPlaylistItem[] = [
    { item: track("same") },
    { item: track("same") },
    { item: track("other") },
  ];
  const findings = await analyzePlaylistTracks(api, items, undefined, { batchSize: 25 });

  assert.equal(findings.length, 2);
  assert.deepEqual(findings.find((finding) => finding.id === "same")?.sourcePositions, [0, 1]);
});



test("a 3,800-track playlist is deduplicated and fully resumed from cache", async () => {
  let searchCalls = 0;
  let latestStats: { cachedTracks: number; batchesCompleted: number } | null = null;
  const api = {
    getRequestMetrics: () => ({
      totalRequests: searchCalls,
      searchRequests: searchCalls,
      rateLimitResponses: 0,
      quotaExceededResponses: 0,
      retries: 0,
    }),
    searchTracks: async () => {
      searchCalls += 1;
      return {
        tracks: [],
        pages: 1,
        truncated: false,
        bestMatchIncluded: false,
      };
    },
  } as unknown as SpotifyApi;

  const uniqueTracks = Array.from({ length: 3800 }, (_, index) =>
    track("large-" + index)
  );
  const items: SpotifyPlaylistItem[] = uniqueTracks.map((item) => ({ item }));
  items.push({ item: uniqueTracks[0] }, { item: uniqueTracks[100] });

  const firstPass = await analyzePlaylistTracks(
    api,
    items,
    (_completed, _total, stats) => {
      latestStats = stats;
    },
    { batchSize: 100, maxSearchPages: 1 }
  );

  assert.equal(firstPass.length, 3800);
  assert.deepEqual(firstPass[0].sourcePositions, [0, 3800]);
  assert.deepEqual(firstPass[100].sourcePositions, [100, 3801]);
  assert.equal(searchCalls, 3800);
  assert.equal(latestStats?.batchesCompleted, 38);

  const secondPass = await analyzePlaylistTracks(
    api,
    items,
    (_completed, _total, stats) => {
      latestStats = stats;
    },
    { batchSize: 100, maxSearchPages: 1 }
  );

  assert.equal(secondPass.length, 3800);
  assert.equal(searchCalls, 3800, "valid cached findings must not trigger new searches");
  assert.equal(latestStats?.cachedTracks, 3800);
});

test("analysis stops the worker pool when Spotify reports quota exceeded", async () => {
  const api = {
    getRequestMetrics: () => ({
      totalRequests: 1,
      searchRequests: 1,
      rateLimitResponses: 1,
      quotaExceededResponses: 1,
      retries: 0,
    }),
    searchTracks: async () => {
      throw new SpotifyApiRequestError(
        "Quota exceeded",
        429,
        "QUOTA_EXCEEDED",
        3600
      );
    },
  } as unknown as SpotifyApi;

  await assert.rejects(
    analyzePlaylistTracks(api, [{ item: track("quota-stop") }]),
    (error: unknown) =>
      error instanceof SpotifyApiRequestError && error.isQuotaExceeded
  );
});

test("analysis pauses at the end of a block and returns progressive results", async () => {
  let paused = false;
  const api = {
    getRequestMetrics: () => ({
      totalRequests: 0,
      searchRequests: 0,
      rateLimitResponses: 0,
      quotaExceededResponses: 0,
      retries: 0,
    }),
    searchTracks: async () => ({
      tracks: [],
      pages: 1,
      truncated: false,
      bestMatchIncluded: false,
    }),
  } as unknown as SpotifyApi;

  const items: SpotifyPlaylistItem[] = Array.from({ length: 26 }, (_, index) => ({
    item: track("pause-" + index),
  }));
  let deliveredBatch = 0;
  const findings = await analyzePlaylistTracks(
    api,
    items,
    undefined,
    {
      batchSize: 25,
      shouldPause: () => paused,
      onBatchComplete: (partial) => {
        deliveredBatch = partial.length;
        paused = true;
      },
    }
  );

  assert.equal(deliveredBatch, 25);
  assert.equal(findings.length, 25);
});

test("contiguous replacements are batched and restore remains available", async () => {
  const api = createPlaylistApi();
  const result = await replacePlaylistOccurrences(
    api as unknown as SpotifyApi,
    sourcePlaylist(),
    track("source"),
    track("replacement"),
    [1, 2],
    "tester"
  );

  assert.equal(result.status, "completed");
  assert.equal(api.addCalls.length, 1);
  assert.deepEqual(api.addCalls[0], {
    uris: [track("replacement").uri, track("replacement").uri],
    position: 1,
  });
  assert.deepEqual(api.uris(), [
    track("a").uri,
    track("replacement").uri,
    track("replacement").uri,
    track("b").uri,
  ]);
  assert.ok(result.undoPlan);

  await restorePlaylistReplacement(api as unknown as SpotifyApi, result.undoPlan!, "tester");
  assert.deepEqual(api.uris(), [
    track("a").uri,
    track("source").uri,
    track("source").uri,
    track("b").uri,
  ]);
});


test("a restore interrupted after an accepted insertion can be resumed safely", async () => {
  const api = createPlaylistApi();
  const replaced = await replacePlaylistOccurrences(
    api as unknown as SpotifyApi,
    sourcePlaylist(),
    track("source"),
    track("replacement"),
    [1, 2],
    "tester"
  );
  assert.ok(replaced.undoPlan);

  api.loseNextAddResponse();
  await assert.rejects(
    restorePlaylistReplacement(api as unknown as SpotifyApi, replaced.undoPlan!, "tester"),
    (error: unknown) => error instanceof OptimizerPartialOperationError
  );

  const restoreJournals = (await getOptimizerOperations("tester")).filter(
    (entry) => entry.kind === "restore"
  );
  assert.equal(restoreJournals.length, 1);
  assert.equal(restoreJournals[0].status, "partial");

  await recoverOptimizerOperation(
    api as unknown as SpotifyApi,
    restoreJournals[0]
  );

  assert.deepEqual(api.uris(), [
    track("a").uri,
    track("source").uri,
    track("source").uri,
    track("b").uri,
  ]);
  assert.equal(api.addCalls.length, 2, "resume must not repeat the accepted restore insertion");
  assert.equal(restoreJournals[0].status, "completed");
});

test("recovery refuses to mutate a playlist changed outside the optimizer", async () => {
  const api = createPlaylistApi({ loseFirstAddResponse: true });
  await assert.rejects(
    replacePlaylistOccurrences(
      api as unknown as SpotifyApi,
      sourcePlaylist(),
      track("source"),
      track("replacement"),
      [1, 2],
      "tester"
    ),
    (error: unknown) => error instanceof OptimizerPartialOperationError
  );

  const operations = await getOptimizerOperations("tester");
  api.mutateExternally();

  await assert.rejects(
    recoverOptimizerOperation(api as unknown as SpotifyApi, operations[0]),
    (error: unknown) =>
      error instanceof OptimizerPartialOperationError &&
      /modificata al di fuori/.test(error.message)
  );

  assert.equal(api.addCalls.length, 1, "conflict recovery must not issue another add");
  assert.equal(operations[0].status, "conflict");
  assert.equal(api.uris().at(-1), track("external").uri);
});

test("recovery reconciles a POST that Spotify accepted but whose response was lost", async () => {
  const api = createPlaylistApi({ loseFirstAddResponse: true });

  await assert.rejects(
    replacePlaylistOccurrences(
      api as unknown as SpotifyApi,
      sourcePlaylist(),
      track("source"),
      track("replacement"),
      [1, 2],
      "tester"
    ),
    (error: unknown) => error instanceof OptimizerPartialOperationError
  );

  const operations = await getOptimizerOperations("tester");
  assert.equal(operations.length, 1);
  assert.equal(operations[0].status, "partial");
  assert.equal(operations[0].pendingRunPosition, 1);
  assert.equal(api.addCalls.length, 1);

  await recoverOptimizerOperation(api as unknown as SpotifyApi, operations[0]);

  assert.deepEqual(api.uris(), [
    track("a").uri,
    track("replacement").uri,
    track("replacement").uri,
    track("b").uri,
  ]);
  assert.equal(api.addCalls.length, 1, "recovery must not duplicate an accepted insert");
  assert.equal(operations[0].status, "completed");
});


test("album tracks only recommend a newer album edition, never a compilation", async () => {
  const source = track("source-album", "Song");
  source.album = { ...source.album, album_type: "album", release_date: "2020-01-01" };
  source.external_ids = { isrc: "USABC2600001" };

  const compilation = track("compilation-version", "Song");
  compilation.album = { ...compilation.album, album_type: "compilation" };
  compilation.external_ids = { isrc: "USABC2600001" };

  const deluxeEdition = track("deluxe-edition", "Song");
  deluxeEdition.album = {
    ...deluxeEdition.album,
    id: "album-deluxe",
    name: "Original Album (Deluxe Edition)",
    album_type: "album",
    release_date: "2022-01-01",
  };
  deluxeEdition.external_ids = { isrc: "USABC2600001" };

  const api = {
    getRequestMetrics: () => ({
      totalRequests: 1,
      searchRequests: 1,
      rateLimitResponses: 0,
      quotaExceededResponses: 0,
      retries: 0,
    }),
    searchTracks: async () => ({
      tracks: [compilation, deluxeEdition],
      pages: 1,
      truncated: false,
      bestMatchIncluded: false,
    }),
  } as unknown as SpotifyApi;

  const findings = await analyzePlaylistTracks(
    api,
    [{ item: source }],
    undefined,
    { batchSize: 25, maxSearchPages: 1 }
  );
  const finding = findings[0];

  assert.equal(finding.recommendation?.track.id, "deluxe-edition");
  assert.ok(finding.alternatives.some((item) => item.track.id === "deluxe-edition"));
  assert.ok(finding.alternatives.every((item) => item.track.album?.album_type === "album"));
});

test("album-track analysis leaves the source unchanged when only a compilation is found", async () => {
  const source = track("source-album-only-compilation", "Song");
  source.album = { ...source.album, album_type: "album" };
  source.external_ids = { isrc: "USABC2600002" };

  const compilation = track("compilation-only", "Song");
  compilation.album = { ...compilation.album, album_type: "compilation" };
  compilation.external_ids = { isrc: "USABC2600002" };

  const api = {
    getRequestMetrics: () => ({
      totalRequests: 2,
      searchRequests: 2,
      rateLimitResponses: 0,
      quotaExceededResponses: 0,
      retries: 0,
    }),
    searchTracks: async () => ({
      tracks: [compilation],
      pages: 1,
      truncated: false,
      bestMatchIncluded: false,
    }),
  } as unknown as SpotifyApi;

  const findings = await analyzePlaylistTracks(
    api,
    [{ item: source }],
    undefined,
    { batchSize: 25, maxSearchPages: 1 }
  );
  const finding = findings[0];

  assert.equal(finding.recommendation, null);
  assert.equal(finding.category, "unresolved");
  assert.equal(finding.alternatives.length, 0);
});


test("recommendation sources follow Compilation -> Single -> EP -> Album", async () => {
  const cases: Array<{
    sourceType: "compilation" | "single" | "ep" | "album";
    candidateType: "compilation" | "single" | "ep" | "album";
    candidateDate?: string;
    expected: boolean;
  }> = [
    { sourceType: "compilation", candidateType: "compilation", candidateDate: "2021-01-01", expected: true },
    { sourceType: "compilation", candidateType: "single", expected: true },
    { sourceType: "compilation", candidateType: "ep", expected: true },
    { sourceType: "compilation", candidateType: "album", expected: true },
    { sourceType: "single", candidateType: "compilation", candidateDate: "2022-01-01", expected: false },
    { sourceType: "single", candidateType: "single", candidateDate: "2021-01-01", expected: true },
    { sourceType: "single", candidateType: "single", candidateDate: "2020-01-01", expected: false },
    { sourceType: "single", candidateType: "ep", expected: true },
    { sourceType: "single", candidateType: "album", expected: true },
    { sourceType: "ep", candidateType: "single", candidateDate: "2022-01-01", expected: false },
    { sourceType: "ep", candidateType: "ep", candidateDate: "2021-01-01", expected: true },
    { sourceType: "ep", candidateType: "ep", candidateDate: "2020-01-01", expected: false },
    { sourceType: "ep", candidateType: "album", expected: true },
    { sourceType: "album", candidateType: "compilation", candidateDate: "2022-01-01", expected: false },
    { sourceType: "album", candidateType: "single", candidateDate: "2022-01-01", expected: false },
    { sourceType: "album", candidateType: "ep", candidateDate: "2022-01-01", expected: false },
    { sourceType: "album", candidateType: "album", candidateDate: "2021-01-01", expected: true },
    { sourceType: "album", candidateType: "album", candidateDate: "2020-01-01", expected: false },
  ];

  for (const [index, scenario] of cases.entries()) {
    const source = track("policy-source-" + index, "Song");
    source.album = {
      ...source.album,
      album_type: scenario.sourceType,
      release_date: "2020-01-01",
    };
    source.external_ids = { isrc: "USABC2600100" };

    const candidate = track("policy-candidate-" + index, "Song");
    candidate.album = {
      ...candidate.album,
      album_type: scenario.candidateType,
      release_date: scenario.candidateDate,
    };
    candidate.external_ids = { isrc: "USABC2600100" };

    const api = {
      getRequestMetrics: () => ({
        totalRequests: 1,
        searchRequests: 1,
        rateLimitResponses: 0,
        quotaExceededResponses: 0,
        retries: 0,
      }),
      searchTracks: async () => ({
        tracks: [candidate],
        pages: 1,
        truncated: false,
        bestMatchIncluded: false,
      }),
    } as unknown as SpotifyApi;

    const findings = await analyzePlaylistTracks(
      api,
      [{ item: source }],
      undefined,
      { batchSize: 25, maxSearchPages: 1 }
    );

    assert.equal(
      findings[0].recommendation?.track.id === candidate.id,
      scenario.expected,
      `${scenario.sourceType} -> ${scenario.candidateType} (${scenario.candidateDate || "date not required"})`
    );
    assert.equal(findings[0].alternatives.length > 0, scenario.expected);
  }
});


test("Spotify dates use DD-MM-YYYY and show unknown precision without inventing dates", () => {
  assert.equal(formatDate("2024-05-03"), "03-05-2024");
  assert.equal(formatDate("2024-05"), "??-05-2024");
  assert.equal(formatDate("2024"), "??-??-2024");
  assert.equal(formatDate(undefined), "Data non disponibile");
  assert.equal(formatDate(undefined, ""), "");
});

test("operation timestamps use DD-MM-YYYY HH:mm", () => {
  const value = "2024-05-03T14:05:00.000Z";
  const date = new Date(value);
  const pad = (part: number) => String(part).padStart(2, "0");
  assert.equal(
    formatDateTime(value),
    `${pad(date.getDate())}-${pad(date.getMonth()+1)}-${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
});
