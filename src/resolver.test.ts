import test from "node:test";
import assert from "node:assert/strict";
import type {
  CachedAlbumResolution,
  CanonicalAlbum,
  HostEnv,
  KindItem,
  KindResolveRequest,
  SourceCandidate,
  SourceQuery,
  ReleaseMember,
} from "./types.ts";
import { KVCache, isHostFaultOrAbort } from "./kv.ts";
import { WebDAVSource } from "./webdav.ts";
import { md5 } from "./md5.ts";
import { createHandler } from "./index.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { MusicCatalog } from "./catalog.ts";
import {
  stripEditionSuffix,
  normalizeText,
  indexerQueryText,
  joinedArtistSpelling,
  coreReleaseTitle,
} from "./normalize.ts";
import {
  AlbumResolver,
  capFileListProbes,
  albumCacheKey,
  archiveSingleTrackOf,
  deadlineBudgetMs,
  buildArchiveTrackHint,
  classifyReleaseQuality,
  classifyVideoQuality,
  expandReleaseFiles,
  isStrictlyNarrowerQuery,
  isUsenetCandidate,
  matchAlbumReleaseFiles,
  matchConcertReleaseFiles,
  preScoreAlbumCandidate,
  preScoreConcertCandidate,
  searchIncomplete,
  searchRefused,
  searchMemoKey,
} from "./resolver.ts";
import { buildConcertItem, getCuratedConcertById } from "./concerts.ts";
import { isRejectedReleaseForRequest, parseTrackFilename } from "./normalize.ts";

function makeFakeHost(opts: {
  onResolve?: HostEnv["sources"]["resolve"];
  settings?: Record<string, unknown>;
} = {}): { env: HostEnv; kvMap: Map<string, string>; calls: SourceQuery[] } {
  const kvMap = new Map<string, string>();
  const calls: SourceQuery[] = [];
  let now = 1_760_000_000_000;
  const env: HostEnv = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k) => kvMap.get(k) ?? null,
      put: (k, v) => { kvMap.set(k, v); },
      delete: (k) => { kvMap.delete(k); },
      list: (prefix = "") => Array.from(kvMap.keys()).filter((k) => k.startsWith(prefix)),
    },
    http: {
      fetch: () => ({ status: 404, body: "" }),
    },
    settings: {
      get: () => opts.settings || {},
    },
    sources: {
      resolve: (q) => {
        calls.push(q);
        return opts.onResolve ? opts.onResolve(q) : { candidates: [] };
      },
    },
  };
  return { env, kvMap, calls };
}

function sampleDiscoveryAlbum(): CanonicalAlbum {
  return {
    id: "al-302127",
    deezerAlbumId: 302127,
    artistId: "ar-27",
    deezerArtistId: 27,
    artistName: "Daft Punk",
    title: "Discovery",
    releaseDate: "2001-03-07",
    year: 2001,
    releaseType: "album",
    genres: ["Electronic"],
    label: "Daft Life Ltd.",
    fans: 345823,
    durationSec: 1200,
    trackCount: 4,
    discCount: 1,
    coverXL: "https://example.test/cover.jpg",
    coverBig: "https://example.test/cover500.jpg",
    curation: ["classic-album"],
    tracks: [
      { id: "tr-1", deezerTrackId: 1, title: "One More Time", disc: 1, trackNumber: 1, durationSec: 320, explicit: false, artistName: "Daft Punk" },
      { id: "tr-2", deezerTrackId: 2, title: "Aerodynamic", disc: 1, trackNumber: 2, durationSec: 212, explicit: false, artistName: "Daft Punk" },
      { id: "tr-3", deezerTrackId: 3, title: "Digital Love", disc: 1, trackNumber: 3, durationSec: 301, explicit: false, artistName: "Daft Punk" },
      { id: "tr-4", deezerTrackId: 4, title: "Harder, Better, Faster, Stronger", disc: 1, trackNumber: 4, durationSec: 224, explicit: false, artistName: "Daft Punk" },
    ],
  };
}

function withFakeSceneLogin(env: HostEnv) {
  const stored = new Map<string, string>();
  const fetch = env.http.fetch;
  env.secret = {
    get: (key) => key === "webdavPassword" ? String(env.now()) : stored.get(key) ?? "",
    set: (key, value) => { stored.set(key, value); },
  };
  env.http.fetch = (request) => {
    if (request.url.endsWith("/api/auth/login")) {
      return { status: 200, headers: { "Set-Cookie": "mock_session=fixture; Path=/" }, body: '{"success":true}' };
    }
    if (request.url.endsWith("/api/auth/session")) {
      return { status: 200, body: '{"authenticated":true}' };
    }
    return fetch(request);
  };
}

test("Scene-FTP retries once, backs off progressively, and keeps cached folders", () => {
  const settings = { webdavUsername: "fixture", playbackSources: ["webdav"] };
  const { env } = makeFakeHost({ settings });
  let now = env.now();
  env.now = () => now;
  env.secret = { get: () => String(now), set: () => {} };
  const album = sampleDiscoveryAlbum();
  const cachedAlbum = { ...album, id: "al-1", title: "Discovery CD" };
  const cache = new KVCache(env);
  let requests = 0;
  let status = 200;
  env.http.fetch = () => {
    requests++;
    return {
      status,
      body: JSON.stringify({ r: [{ t: "d", n: "/media/MUSIC/LOSSLESS/Daft_Punk-Discovery-CD-FLAC-2001-GRP" }] }),
    };
  };
  withFakeSceneLogin(env);
  const webdav = new WebDAVSource(env, cache, settings);
  assert.ok(webdav.start());
  assert.equal(webdav.folders(cachedAlbum).length, 1);
  cache.set(`album_v2:${album.id}`, album, 3_600_000);
  const handle = createHandler(env);
  const resolve = () => handle({
    method: "POST", path: "/ether/v1/kinds/music/resolve",
    body: { item: trackItemFor(album, 0) },
  }).body as { pending?: boolean; retryInMs?: number; ttlSec?: number; reason?: string };

  status = 503;
  assert.equal(resolve().retryInMs, 1_000);
  assert.equal(resolve().pending, true);
  assert.equal(requests, 2);
  now += 1_000;
  for (const [i, delay] of [30, 60, 120, 300, 300].entries()) {
    const skipped = resolve();
    assert.equal(skipped.ttlSec, delay);
    assert.match(skipped.reason ?? "", /Scene-FTP was skipped/);
    const health = handle({ method: "GET", path: "/ether/v1/setup/test-scene-ftp" }).body as {
      message: string; retryAt: number;
    };
    assert.match(health.message, /site answered 503.*retrying at \d{2}:\d{2}/);
    assert.equal(health.retryAt, now + delay * 1_000);
    const freshSource = new WebDAVSource(env, new KVCache(env), settings);
    assert.ok(freshSource.start());
    assert.equal(freshSource.folders(cachedAlbum).length, 1);
    assert.equal(resolve().ttlSec, delay);
    assert.equal(requests, 3 + i);
    now += delay * 1_000;
  }

  status = 200;
  const recovered = new WebDAVSource(env, new KVCache(env), settings);
  assert.ok(recovered.start());
  assert.equal(recovered.folders(album).length, 1);
  assert.equal(recovered.feedStatus(), undefined);
  status = 503;
  assert.equal(recovered.folders({ ...album, id: "al-2", title: "Another album" }).length, 0);
  assert.equal(recovered.feedLookupBackoff?.retryAt, now + 1_000);
});

test("Scene-FTP skips stale search paths and plays only exact hrefs from the release listing", () => {
  const settings = { webdavUsername: "fixture", playbackSources: ["webdav"] };
  const { env } = makeFakeHost({ settings });
  let now = env.now();
  env.now = () => now;
  const logs: string[] = [];
  env.log = (...args) => { logs.push(args.map(String).join(" ")); };
  env.secret = { get: () => String(env.now()), set: () => {} };
  const album = sampleDiscoveryAlbum();
  const origin = "https://scene-ftp.com";
  album.tracks[0].title = "One More Time (Mix)";
  const root = "/webdav/media/MUSIC/MP3/";
  const stale = root + "Daft%20Punk-Discovery-MP3-2001-OLD-FTP/";
  const live = root + "Daft%20Punk-Discovery-MP3-2001-YES-FTP/";
  const file = live + "01_One%20More%20Time%20%28Mix%29.mp3";
  let available = true;
  const listed: string[] = [];
  env.http.fetch = (request) => {
    if (request.url.startsWith(origin + "/api/search?")) {
      now += 420;
      const query = new URL(request.url);
      assert.equal(query.searchParams.get("q"), "daft punk discovery");
      assert.deepEqual(query.searchParams.getAll("scope"), ["/ftp/MP3", "/ftp/FLAC", "/ftp/LOSSLESS"]);
      assert.equal(query.searchParams.get("pageSize"), "50");
      assert.equal(request.headers?.Accept, undefined);
      return { status: 200, body: JSON.stringify({ r: [
        { t: "d", n: "/ftp/EBOOKS/2026-05/Daft_Punk-Discovery-MP3-2001-BOOK-FTP" },
        { t: "d", n: "/ftp/MP3/2026-05/Other_Artist-Discovery-MP3-2001-GRP-FTP" },
        { t: "d", n: "/ftp/MP3/2026-05/Daft_Punk-Discovery-MP3-2001-OLD-FTP" },
        { t: "f", n: "/ftp/MP3/2026-04/Daft_Punk-Discovery-MP3-2001-YES-FTP/01_One More Time (Mix).mp3" },
        { t: "d", n: "/ftp/MP3/2026-04" },
      ] }) };
    }
    assert.equal(request.method, "PROPFIND");
    assert.equal(request.headers?.Depth, "1");
    assert.ok(request.url === origin + stale || request.url === origin + live);
    listed.push(request.url);
    now += 160;
    if (request.url === origin + stale || !available) return { status: 404, body: "" };
    const hrefs = [file, ...album.tracks.slice(1).map((track) =>
      live + track.trackNumber + "_" + encodeURIComponent(track.title) + ".mp3"),
      stale + "01_One%20More%20Time.mp3"];
    return { status: 200, body: `<multistatus>${hrefs.map((href) =>
      `<response><href>${href}</href><getcontentlength>5000000</getcontentlength></response>`).join("")}</multistatus>` };
  };

  withFakeSceneLogin(env);
  const cache = new KVCache(env);
  cache.set(`album_v2:${album.id}`, album, 48 * 3_600_000);
  const handle = createHandler(env);
  const resolve = (trackIndex = 0) => handle({
    method: "POST", path: "/ether/v1/kinds/music/resolve", body: { item: trackItemFor(album, trackIndex) },
  }).body as { sources: Array<{ url: string; mediaFacts?: { codec?: string; container?: string } }>; reason?: string };

  assert.equal(resolve().sources[0]?.url, origin + file);
  assert.equal(resolve().sources[0]?.url, origin + file);
  assert.deepEqual(listed.sort(), [origin + stale, origin + live].sort());
  assert.ok(logs.some((line) => line.includes("search 420 ms, PROPFIND 320 ms in 2 requests")));
  now += 23 * 3_600_000;
  cache.delete(`album_v2:${album.id}`);
  const warmLog = logs.length;
  const next = resolve(1).sources[0];
  assert.equal(next?.url, origin + live + "2_Aerodynamic.mp3");
  assert.deepEqual(next?.mediaFacts, { container: "mp3", codec: "mp3" });
  assert.equal(listed.length, 2);
  assert.ok(logs.slice(warmLog).some((line) => line.includes("KV reads 0 ms in 3 calls")));
  assert.ok(logs.slice(warmLog).some((line) => line.includes(live) && line.includes("verified track cache")));
  assert.ok(logs.slice(warmLog).some((line) => line.includes("catalogue 0 ms, matching 0 ms")));
  cache.set(`album_v2:${album.id}`, album, 48 * 3_600_000);
  assert.ok(logs.some((line) => line.includes("search 0 ms, PROPFIND 0 ms in 0 requests")));

  available = false;
  for (const key of env.kv.list("dav_v1:").filter((key) => key.includes(":folder:v2:"))) env.kv.delete(key);
  const missing = resolve();
  assert.deepEqual(missing.sources, []);
  assert.match(missing.reason ?? "", /could not find the release folder/);
});

test("Scene-FTP prefers an incomplete FLAC release for tracks it has and logs an MP3 fallback", () => {
  const settings = { webdavUsername: "fixture", playbackSources: ["webdav"] };
  const { env } = makeFakeHost({ settings });
  const album = sampleDiscoveryAlbum();
  const logs: string[] = [];
  const listed: string[] = [];
  env.log = (...args) => { logs.push(args.map(String).join(" ")); };
  env.http.fetch = ({ url, method }) => {
    if (url.includes("/api/search?")) return { status: 200, body: JSON.stringify({ r: [
      { t: "d", n: "/ftp/MP3/2026-05/Daft_Punk-Discovery-MP3-2001-ENViED-FTP" },
      { t: "d", n: "/ftp/FLAC/2026-05/Daft_Punk-Discovery-24BIT-FLAC-2001-TiMES" },
    ] }) };
    assert.equal(method, "PROPFIND");
    const path = new URL(url).pathname;
    listed.push(path);
    const flac = path.includes("/LOSSLESS/");
    if (flac && path.endsWith("-FTP/")) return { status: 404, body: "" };
    const files = (flac ? album.tracks.slice(0, -1) : album.tracks).map((track) => {
      const href = path + track.trackNumber + "_" + encodeURIComponent(track.title) + (flac ? ".flac" : ".mp3");
      return `<response><href>${href}</href><getcontentlength>${flac ? 30000000 : 5000000}</getcontentlength></response>`;
    });
    return { status: 207, body: `<multistatus>${files.join("")}</multistatus>` };
  };
  withFakeSceneLogin(env);
  new KVCache(env).set(`album_v2:${album.id}`, album, 3_600_000);
  const handle = createHandler(env);
  const resolve = (index: number) => (handle({
    method: "POST", path: "/ether/v1/kinds/music/resolve", body: { item: trackItemFor(album, index) },
  }).body as { sources: Array<{ url: string }> }).sources[0]?.url;
  assert.match(resolve(0) ?? "", /-TiMES\/.*\.flac$/);
  assert.ok(listed.every((path) => path.includes("/LOSSLESS/")));
  assert.match(resolve(3) ?? "", /-ENViED-FTP\/.*\.mp3$/);
  assert.ok(logs.some((line) => line.includes("-TiMES: listing has no match for the requested track")));
  assert.match(resolve(1) ?? "", /-TiMES\/.*\.flac$/);
});

test("Scene-FTP discovers old cached DAV folders during a search outage", () => {
  const settings = { webdavUsername: "fixture", playbackSources: ["webdav"] };
  const { env } = makeFakeHost({ settings });
  env.secret = { get: () => String(env.now()), set: () => {} };
  const album = sampleDiscoveryAlbum();
  const cache = new KVCache(env);
  const origin = "https://scene-ftp.com";
  const folder = "/webdav/media/MUSIC/MP3/Daft%20Punk-Discovery-MP3-2001-GRP/";
  const scope = "dav_v1:" + md5(JSON.stringify([
    { origin, path: "/webdav/", query: "" },
    { origin, path: "/api/rss/uploads", query: "" }, settings.webdavUsername,
  ]));
  cache.set(scope + ":folder:" + md5(folder), [
    { index: 0, path: "old.mp3", size: 1_000_000, url: origin + folder + "old.mp3" },
  ], 1);
  cache.set(`album_v2:${album.id}`, album, 3_600_000);
  const calls: string[] = [];
  env.http.fetch = ({ url, method }) => {
    calls.push(url);
    if (url.startsWith(origin + "/api/search?")) return { status: 503, body: "" };
    assert.equal(url, origin + folder);
    if (method === "HEAD") return { status: 200, body: "" };
    return { status: 207, body: `<multistatus>${album.tracks.map((track) =>
      `<response><href>${folder}${track.trackNumber}_${encodeURIComponent(track.title)}.mp3</href><getcontentlength>5000000</getcontentlength></response>`).join("")}</multistatus>` };
  };
  withFakeSceneLogin(env);
  const result = createHandler(env)({
    method: "POST", path: "/ether/v1/kinds/music/resolve", body: { item: trackItemFor(album, 0) },
  }).body as { sources: Array<{ url: string }> };
  assert.equal(result.sources[0]?.url, origin + folder + "1_One%20More%20Time.mp3");
  assert.deepEqual(calls.slice(1), [origin + folder]);
});

test("Scene-FTP reuses confirmed sessions and backs off failed sign-ins", () => {
  const settings = { webdavUsername: "fixture", playbackSources: ["webdav"] };
  const { env, kvMap } = makeFakeHost({ settings });
  let now = env.now();
  env.now = () => now;
  const secrets = new Map<string, string>();
  env.secret = {
    get: (key) => key === "webdavPassword" ? String(1) : secrets.get(key) ?? "",
    set: (key, value) => { secrets.set(key, value); },
  };
  const album = sampleDiscoveryAlbum();
  let logins = 0;
  let confirmations = 0;
  let searches = 0;
  let rejectCookie = false;
  let rejectLogin = false;
  env.http.fetch = (req) => {
    const path = new URL(req.url).pathname;
    assert.equal(Boolean(req.headers?.Authorization), false);
    if (path === "/api/auth/login") {
      logins++;
      assert.equal(req.method, "POST");
      assert.equal(req.headers?.["Content-Type"], "application/json");
      assert.equal(Object.keys(JSON.parse(req.body ?? "{}")).sort().join(","), "password,username");
      if (rejectLogin) return { status: 401, body: "" };
      return {
        status: 200, body: '{"success":true}',
        headers: { "Set-Cookie": `mock_session=fixture${logins}; Path=/; Max-Age=600; HttpOnly` },
      };
    }
    const hasCookie = req.headers?.Cookie === `mock_session=fixture${logins}`;
    if (path === "/api/auth/session") {
      confirmations++;
      assert.ok(hasCookie);
      return { status: 200, body: '{"authenticated":true}' };
    }
    searches++;
    if (!hasCookie || rejectCookie) {
      rejectCookie = false;
      return { status: 401, body: "" };
    }
    return { status: 200, body: '{"r":[]}' };
  };
  const lookup = (id: number) => {
    const source = new WebDAVSource(env, new KVCache(env), settings);
    assert.ok(source.start());
    source.folders({ ...album, id: `al-${id}`, title: `Fixture volume ${id}` });
    return source.feedStatus();
  };

  assert.equal(lookup(1), undefined);
  assert.equal(lookup(2), undefined);
  assert.deepEqual([logins, confirmations, searches], [1, 1, 2]);
  assert.equal([...kvMap.values()].some((value) => value.includes("mock_session")), false);
  now += 31_000;
  rejectCookie = true;
  assert.equal(lookup(3), undefined);
  assert.deepEqual([logins, confirmations, searches], [2, 2, 4]);
  assert.equal([...kvMap.keys()].filter((key) => key.includes(":search:v7:")).length, 3);
  now += 31_000;
  rejectCookie = true;
  rejectLogin = true;
  for (const [i, delay] of [300_000, 1_800_000, 7_200_000, 7_200_000].entries()) {
    const health = lookup(4 + i);
    assert.match(health?.message ?? "", /Scene-FTP sign-in failed/);
    assert.equal(health?.retryAt, now + delay);
    assert.equal(lookup(4 + i)?.retryAt, now + delay);
    assert.equal(logins, 3 + i);
    now += delay;
  }
  rejectLogin = false;
  assert.equal(lookup(8), undefined);
  assert.equal(confirmations, 3);
});

test("Scene-FTP batches two exact release listings with no HEAD", () => {
  const settings = { webdavUsername: "fixture" };
  const { env } = makeFakeHost();
  env.secret = { get: () => String(1), set: () => {} };
  const calls: string[] = [];
  env.http.fetch = (req) => {
    const path = new URL(req.url).pathname;
    calls.push(req.method ?? "GET");
    assert.match(path, /-2001-GRP(?:-FTP)?\/$/);
    assert.equal(req.headers?.Depth, "1");
    if (!path.endsWith("-FTP/")) return { status: 404, body: "" };
    return { status: 207, body:
      `<multistatus><response><href>${path}01.mp3</href><getcontentlength>800000</getcontentlength></response></multistatus>` };
  };
  const source = new WebDAVSource(env, new KVCache(env), settings);
  assert.ok(source.start());
  const [normal, duplicate] = source.foldersFromReleaseNames(["Artist-Album-MP3-2001-GRP"]);
  env.http.fetchMany = (requests, options) => {
    assert.equal(options.concurrency, 2);
    assert.equal(requests.length, 2);
    return requests.map(env.http.fetch);
  };
  const [missing, found] = source.listFiles([normal, duplicate]);
  assert.deepEqual(missing, []);
  assert.equal(found.length, 1);
  assert.deepEqual(source.cachedFiles(normal), []);
  assert.deepEqual(calls, ["PROPFIND", "PROPFIND"]);
});

test("Scene-FTP search diagnoses an empty result, expires it in two minutes, and tests a saved query", () => {
  const settings = { webdavUsername: "fixture", playbackSources: ["webdav"] };
  const { env, kvMap } = makeFakeHost({ settings });
  let now = env.now();
  env.now = () => now;
  const sample = sampleDiscoveryAlbum();
  const album = { ...sample, artistName: "Pink Floyd", title: "Pink Floyd (Live at Pompeii - MCMLXXII - 2025 Mix)" };
  const cache = new KVCache(env);
  cache.set(`album_v2:${album.id}`, album, 3_600_000);
  kvMap.set("scene-ftp:index:v3:LOSSLESS:snapshot", "fixture");
  kvMap.set("scene-ftp:index:v3:MP3:attempt", "fixture");
  kvMap.set("scene-ftp:legacy-index-removed", JSON.stringify({ v: true, exp: now + 60_000 }));
  kvMap.set("scene-ftp:other-setting", "keep");
  const logs: string[] = [];
  env.log = (...args) => { logs.push(args.map(String).join(" ")); };
  const searches: string[] = [];
  env.http.fetch = (request) => {
    const url = new URL(request.url);
    assert.equal(url.pathname, "/api/search");
    const query = url.searchParams.get("q") ?? "";
    searches.push(query);
    const results = query === "Fixture Words" ? Array.from({ length: 6 }, (_, i) => ({
      n: `/media/MUSIC/MP3/Fixture-${i + 1}`, t: "d",
    })) : [];
    if (query === "Fixture Words") assert.equal(url.searchParams.get("scope"), "/ftp/FLAC");
    if (query === "Fixture Default") {
      assert.deepEqual(url.searchParams.getAll("scope"), ["/ftp/MP3", "/ftp/FLAC", "/ftp/LOSSLESS"]);
    }
    return { status: 200, body: JSON.stringify({ sessionToken: "sensitive-placeholder", r: results }) };
  };
  withFakeSceneLogin(env);
  const handle = createHandler(env);
  const resolve = () => handle({
    method: "POST", path: "/ether/v1/kinds/music/resolve", body: { item: trackItemFor(album, 0) },
  }).body as { reason?: string };

  assert.equal(resolve().reason, "Scene-FTP search found no match for pink floyd pompeii");
  assert.equal(kvMap.has("scene-ftp:index:v3:LOSSLESS:snapshot"), false);
  assert.equal(kvMap.has("scene-ftp:index:v3:MP3:attempt"), false);
  assert.equal(kvMap.has("scene-ftp:legacy-index-removed"), false);
  assert.equal(kvMap.get("scene-ftp:other-setting"), "keep");
  now += 119_000;
  resolve();
  assert.deepEqual(searches, ["pink floyd pompeii"]);
  now += 1_001;
  resolve();
  assert.deepEqual(searches, ["pink floyd pompeii", "pink floyd pompeii"]);
  assert.ok(logs.some((line) => line.includes('search "pink floyd pompeii": HTTP 200, results 0')));
  assert.ok(logs.some((line) => line.includes("login HTTP 200, session HTTP 200, cookie present")));
  assert.ok(logs.every((line) => !line.includes("mock_session")));

  const action = handle({
    method: "POST", path: "/ether/v1/setup/test-scene-ftp-search",
    body: { fields: { sceneFtpSearchQuery: "Fixture Words", sceneFtpSearchScope: "/ftp/FLAC/" } },
  }).body as {
    ok: boolean; status: number; resultCount: number; names: string[]; detail: string;
    bodyKeys: string[]; bodyPreview: string; loginStatus: number; sessionStatus: number; cookiePresent: boolean;
  };
  assert.equal(action.ok, true);
  assert.equal(action.status, 200);
  assert.equal(action.resultCount, 6);
  assert.deepEqual(action.names, ["Fixture-1", "Fixture-2", "Fixture-3", "Fixture-4", "Fixture-5"]);
  assert.match(action.detail, /HTTP 200, 6 results/);
  assert.deepEqual(action.bodyKeys, ["sessionToken", "r"]);
  assert.match(action.bodyPreview, /Fixture-1/);
  assert.ok(new TextEncoder().encode(action.bodyPreview).length <= 300);
  assert.ok(!action.bodyPreview.includes("sensitive-placeholder"));
  assert.ok(logs.every((line) => !line.includes("sensitive-placeholder")));
  assert.deepEqual([action.loginStatus, action.sessionStatus, action.cookiePresent], [200, 200, true]);
  assert.ok(logs.some((line) => line.includes("Scene-FTP search results") && line.includes("Fixture-6")));
  const defaultScope = handle({
    method: "POST", path: "/ether/v1/setup/test-scene-ftp-search",
    body: { fields: { sceneFtpSearchQuery: "Fixture Default" } },
  }).body as { ok: boolean; scopes: string[] };
  assert.equal(defaultScope.ok, true);
  assert.deepEqual(defaultScope.scopes, ["/ftp/MP3", "/ftp/FLAC", "/ftp/LOSSLESS"]);
});

function trackItemFor(album: CanonicalAlbum, trackIdx: number): KindItem {
  const tr = album.tracks[trackIdx];
  return {
    id: tr.id,
    level: "track",
    parentId: album.id,
    index: trackIdx + 1,
    title: tr.title,
    playable: true,
    year: album.year,
    fields: {
      artistName: album.artistName,
      albumTitle: album.title,
      duration: tr.durationSec,
      disc: tr.disc,
    },
    hints: {
      albumId: album.id,
      deezerAlbumId: album.deezerAlbumId,
      deezerTrackId: tr.deezerTrackId,
      artistName: album.artistName,
      albumTitle: album.title,
      year: album.year,
      releaseType: album.releaseType,
      disc: tr.disc,
      trackNumber: tr.trackNumber,
      durationSec: tr.durationSec,
    },
  };
}

test("rejects compilations, discographies, live bootlegs, and tributes for studio albums", () => {
  assert.equal(isRejectedReleaseForRequest("Daft Punk - Greatest Hits (2010) FLAC", "Discovery", "album").rejected, true);
  assert.equal(isRejectedReleaseForRequest("Daft Punk - Complete Discography 1997-2013 FLAC", "Discovery", "album").rejected, true);
  assert.equal(isRejectedReleaseForRequest("Daft Punk - Live at Bercy (2007) FLAC", "Discovery", "album").rejected, true);
  assert.equal(isRejectedReleaseForRequest("Piano Tribute to Daft Punk - Discovery (2015) MP3", "Discovery", "album").rejected, true);
  assert.equal(isRejectedReleaseForRequest("Daft Punk - Discovery (2001) [WEB FLAC]", "Discovery", "album").rejected, false);
  // Genuine live album request should NOT reject live recordings
  assert.equal(isRejectedReleaseForRequest("Daft Punk - Alive 2007 (Live at Bercy) FLAC", "Alive 2007 (Live)", "live").rejected, false);
});

test("quality preference ranks FLAC > ALAC/WAV > MP3 320 > lower lossy and obeys lossless_only", () => {
  const flac = classifyReleaseQuality("Daft Punk - Discovery (2001) [WEB FLAC]", undefined, "flac_preferred");
  const alac = classifyReleaseQuality("Daft Punk - Discovery (2001) [ALAC]", undefined, "flac_preferred");
  const mp3 = classifyReleaseQuality("Daft Punk - Discovery (2001) [MP3 320]", undefined, "flac_preferred");
  const low = classifyReleaseQuality("Daft Punk - Discovery (2001) [MP3 128]", undefined, "flac_preferred");
  assert.ok(flac.points > alac.points);
  assert.ok(alac.points > mp3.points);
  assert.ok(mp3.points > low.points);

  const mp3LosslessOnly = classifyReleaseQuality("Daft Punk - Discovery (2001) [MP3 320]", undefined, "lossless_only");
  assert.ok(mp3LosslessOnly.points < 0);
});

test("parses single-disc and multi-disc track filenames cleanly", () => {
  assert.deepEqual(
    { disc: parseTrackFilename("01 - One More Time.flac").disc, track: parseTrackFilename("01 - One More Time.flac").track, title: parseTrackFilename("01 - One More Time.flac").titleGuess },
    { disc: null, track: 1, title: "One More Time" }
  );
  const d2 = parseTrackFilename("CD2/2-03. Daft Punk - Digital Love.flac", 2);
  assert.equal(d2.disc, 2);
  assert.equal(d2.track, 3);
  assert.equal(d2.titleGuess, "Digital Love");

  const compact = parseTrackFilename("204 - Harder Better Faster Stronger.flac", 2);
  assert.equal(compact.disc, 2);
  assert.equal(compact.track, 4);
});

test("matchAlbumReleaseFiles maps tracks uniquely, ignores artwork/log/cue, and rejects mismatched track counts", () => {
  const album = sampleDiscoveryAlbum();

  // Exact album + non-audio extras (cover.jpg, album.log, album.cue, par2)
  const goodFiles = [
    { index: 0, path: "Discovery/cover.jpg", size: 120_000 },
    { index: 1, path: "Discovery/01 - One More Time.flac", size: 36_800_000 },
    { index: 2, path: "Discovery/02 - Aerodynamic.flac", size: 24_400_000 },
    { index: 3, path: "Discovery/03 - Digital Love.flac", size: 34_600_000 },
    { index: 4, path: "Discovery/04 - Harder, Better, Faster, Stronger.flac", size: 25_700_000 },
    { index: 5, path: "Discovery/Discovery.cue", size: 2_048 },
    { index: 6, path: "Discovery/Discovery.log", size: 4_096 },
  ];
  const res = matchAlbumReleaseFiles(album, "Daft Punk - Discovery (2001) [FLAC]", goodFiles, "flac_preferred");
  assert.equal(res.matched, true);
  assert.equal(res.tracks["tr-1"].fileIndex, 1);
  assert.equal(res.tracks["tr-1"].mime, "audio/flac");
  assert.equal(res.tracks["tr-3"].fileIndex, 3);
  assert.equal(res.tracks["tr-4"].file, "Discovery/04 - Harder, Better, Faster, Stronger.flac");

  // Incomplete release (missing track 4) must be rejected
  const incomplete = matchAlbumReleaseFiles(album, "Daft Punk - Discovery (2001) FLAC", goodFiles.slice(0, 4), "flac_preferred");
  assert.equal(incomplete.matched, false);
  assert.match(incomplete.reason || "", /incomplete/i);

  // Huge multi-album pack (20 files vs 4 expected) must be rejected
  const hugePack = Array.from({ length: 20 }, (_, i) => ({
    index: i,
    path: `Discography/${String(i + 1).padStart(2, "0")} - Track ${i + 1}.flac`,
    size: 25_000_000,
  }));
  const tooMany = matchAlbumReleaseFiles(album, "Daft Punk - Discovery FLAC", hugePack, "flac_preferred");
  assert.equal(tooMany.matched, false);
  assert.match(tooMany.reason || "", /mismatched track count/i);
});

test("a 17-file Oasis anniversary edition maps the 12 studio recordings in order", () => {
  const titles = ["Hello", "Roll With It", "Wonderwall", "Don't Look Back in Anger", "Hey Now!", "Untitled",
    "Some Might Say", "Cast No Shadow", "She's Electric", "Morning Glory", "Untitled", "Champagne Supernova"];
  const album: CanonicalAlbum = {
    ...sampleDiscoveryAlbum(), id: "al-153406392", artistName: "Oasis",
    title: "(What's The Story) Morning Glory?", trackCount: titles.length,
    tracks: titles.map((title, i) => ({
      id: `tr-${i + 1}`, title, deezerTrackId: i + 1, disc: 1, trackNumber: i + 1,
      artistName: "Oasis", explicit: false, durationSec: title === "Untitled" ? 40 : 240,
    })),
  };
  const releaseTitle = "Oasis - (What's The Story) Morning Glory? (30th Anniversary Deluxe Remastered)";
  const studio = titles.map((title, i) => ({
    index: i, path: `CD 1/${i + 1} - ${title} (2025 Remaster).flac`, size: title === "Untitled" ? 4_800_000 : 30_000_000,
  }));
  const bonus = [
    "Wonderwall (Live)", "Hello (Demo)", "Morning Glory (Acoustic Version)", "Roll With It", "Cast No Shadow",
  ].map((title, i) => ({ index: i, path: `CD 2 - Bonus/${i + 1} - ${title}.flac`, size: 30_000_000 }));
  const volumes = [
    { index: 5, path: "album.part2.rar", size: 150_000_000, members: bonus },
    { index: 1, path: "album.part1.rar", size: 320_000_000, members: studio },
  ];
  const result = matchAlbumReleaseFiles(album, releaseTitle, volumes, "flac_preferred");
  assert.equal(result.matched, true);
  assert.equal(result.superset, true);
  assert.equal(result.audioFileCount, 17);
  assert.deepEqual(album.tracks.map((track) => result.tracks[track.id].fileHint), studio.map((file) => file.path));

  const wrongWonderwall = (path: string, size: number) => [
    volumes[0], { ...volumes[1], members: studio.map((file, i) => i === 2 ? { ...file, path, size } : file) },
  ];
  for (const files of [
    wrongWonderwall("CD 1/3 - Wonderwall (Live at Knebworth).flac", 30_000_000),
    wrongWonderwall("CD 1/3 - Wonderwall (Demo Remastered).flac", 30_000_000),
    wrongWonderwall("CD 1/3 - Wonderwall.flac", 60_000),
    wrongWonderwall("CD 1/13 - Wonderwall.flac", 30_000_000),
  ]) {
    assert.equal(matchAlbumReleaseFiles(album, releaseTitle, files, "flac_preferred").matched, false);
  }
});

test("matchAlbumReleaseFiles handles multi-disc albums accurately", () => {
  const multi: CanonicalAlbum = {
    ...sampleDiscoveryAlbum(),
    id: "al-multi",
    title: "The Wall",
    artistName: "Pink Floyd",
    year: 1979,
    trackCount: 4,
    discCount: 2,
    tracks: [
      { id: "tr-d1-1", deezerTrackId: 101, title: "In the Flesh?", disc: 1, trackNumber: 1, durationSec: 199, explicit: false, artistName: "Pink Floyd" },
      { id: "tr-d1-2", deezerTrackId: 102, title: "The Thin Ice", disc: 1, trackNumber: 2, durationSec: 147, explicit: false, artistName: "Pink Floyd" },
      { id: "tr-d2-1", deezerTrackId: 201, title: "Hey You", disc: 2, trackNumber: 1, durationSec: 280, explicit: false, artistName: "Pink Floyd" },
      { id: "tr-d2-2", deezerTrackId: 202, title: "Comfortably Numb", disc: 2, trackNumber: 2, durationSec: 382, explicit: false, artistName: "Pink Floyd" },
    ],
  };

  const files = [
    { index: 0, path: "CD1/01 - In the Flesh.flac", size: 22_000_000 },
    { index: 1, path: "CD1/02 - The Thin Ice.flac", size: 17_000_000 },
    { index: 2, path: "CD2/01 - Hey You.flac", size: 32_000_000 },
    { index: 3, path: "CD2/02 - Comfortably Numb.flac", size: 44_000_000 },
  ];
  const res = matchAlbumReleaseFiles(multi, "Pink Floyd - The Wall (1979) [2CD FLAC]", files, "flac_preferred");
  assert.equal(res.matched, true);
  assert.equal(res.tracks["tr-d1-1"].fileIndex, 0);
  assert.equal(res.tracks["tr-d2-1"].fileIndex, 2);
  assert.equal(res.tracks["tr-d2-2"].fileIndex, 3);
});

test("album-unit resolution resolves ONCE for track 1, prefers FLAC over MP3 320, and serves track 2..4 instantaneously from KV with failover", () => {
  const album = sampleDiscoveryAlbum();
  const flacCand: SourceCandidate = {
    infoHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    title: "Daft Punk - Discovery (2001) [WEB FLAC]",
    size: 130_000_000,
    indexer: "Redacted",
  };
  const mp3Cand: SourceCandidate = {
    nzbUrl: "https://nzb.test/discovery-mp3.nzb",
    title: "Daft Punk - Discovery (2001) [MP3 320]",
    size: 42_000_000,
    indexer: "NZBgeek",
  };
  const compCand: SourceCandidate = {
    infoHash: "cccccccccccccccccccccccccccccccccccccccc",
    title: "Daft Punk - Greatest Hits (2010) [FLAC]",
    size: 200_000_000,
    indexer: "Tracker",
  };

  const { env, calls } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        assert.equal(q.category, "3000,3010,3040");
        return { candidates: [compCand, mp3Cand, flacCand] };
      }
      if (q.kind === "debrid_check") {
        return {
          candidates: (q.infoHashes || []).map((h) => ({ infoHash: h, cached: h === flacCand.infoHash })),
        };
      }
      if (q.kind === "release_files") {
        if (q.candidate?.infoHash === flacCand.infoHash) {
          return {
            candidates: [{
              ...flacCand,
              cached: true,
              files: [
                { index: 0, path: "01 - One More Time.flac", size: 36_800_000 },
                { index: 1, path: "02 - Aerodynamic.flac", size: 24_400_000 },
                { index: 2, path: "03 - Digital Love.flac", size: 34_600_000 },
                { index: 3, path: "04 - Harder, Better, Faster, Stronger.flac", size: 25_700_000 },
              ],
            }],
          };
        }
        if (q.candidate?.nzbUrl === mp3Cand.nzbUrl) {
          return {
            candidates: [{
              ...mp3Cand,
              files: [
                { index: 0, path: "01. One More Time.mp3", size: 12_800_000 },
                { index: 1, path: "02. Aerodynamic.mp3", size: 8_400_000 },
                { index: 2, path: "03. Digital Love.mp3", size: 12_000_000 },
                { index: 3, path: "04. Harder Better Faster Stronger.mp3", size: 8_900_000 },
              ],
            }],
          };
        }
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  // 1. Track 1 cold resolve completes album-unit resolution on first call when fast (preferring FLAC!)
  const req1: KindResolveRequest = { item: trackItemFor(album, 0) };
  const hot1 = resolver.resolve(req1);
  assert.equal(hot1.pending, undefined);
  assert.ok(hot1.sources.length >= 1);
  assert.equal(hot1.sources[0].mime, "audio/flac");
  assert.equal(hot1.sources[0].release?.fileIndex, 0);
  assert.equal(hot1.sources[0].release?.file, "01 - One More Time.flac");
  const callsAfterCold = calls.length;

  // 2. Track 3 plays immediately from the SAME cached album release with ZERO source queries!
  const hot3 = resolver.resolve({ item: trackItemFor(album, 2) });
  assert.equal(hot3.pending, undefined);
  assert.equal(hot3.sources[0].mime, "audio/flac");
  assert.equal(hot3.sources[0].release?.fileIndex, 2);
  assert.equal(hot3.sources[0].release?.file, "03 - Digital Love.flac");
  assert.equal(calls.length, callsAfterCold);

  // 3. Failover: if FLAC release is excluded by client, automatically yields MP3 320 release!
  const failover = resolver.resolve({
    item: trackItemFor(album, 2),
    client: { exclude: [hot3.sources[0].id] },
  });
  assert.equal(failover.sources.length, 1);
  assert.equal(failover.sources[0].mime, "audio/mpeg");
  assert.equal(failover.sources[0].size, undefined);
  assert.equal(failover.sources[0].release?.fileIndex, 2);
  assert.equal(failover.sources[0].release?.file, "03. Digital Love.mp3");
});

test("preScoreAlbumCandidate rejects uncached torrents & honors compilation guard", () => {
  const album = { artistName: "Daft Punk", title: "Discovery", year: 2001, releaseType: "album" as const, durationSec: 3662 };
  const good = preScoreAlbumCandidate(
    { title: "Daft Punk - Discovery (2001) [WEB FLAC]", cached: true, infoHash: "abc", size: 420_000_000 },
    album,
    "flac_preferred"
  );
  assert.equal(good.accepted, true);

  const wrongArtist = preScoreAlbumCandidate(
    { title: "Mike Oldfield - Discovery (1984) [FLAC]", cached: true, infoHash: "def", size: 300_000_000 },
    album,
    "flac_preferred"
  );
  assert.equal(wrongArtist.accepted, false);
});

test("isUsenetCandidate accepts real NZB candidates and rejects Cardigann torrent URLs", () => {
  assert.equal(
    isUsenetCandidate({
      nzbUrl: "https://api.nzbgeek.info/api?t=get&id=abc123",
      indexer: "NZBgeek",
      title: "Miles Davis - Kind of Blue (1959) [FLAC]",
    }),
    true
  );
  assert.equal(
    isUsenetCandidate({
      nzbUrl: "https://www.limetorrents.fun/Miles-Davis-torrent-19999846.html",
      indexer: "LimeTorrents",
      seeders: 12,
      title: "Miles Davis - Kind of Blue (1959) [FLAC]",
    }),
    false
  );
  assert.equal(
    isUsenetCandidate({
      nzbUrl: "https://example.org/download.torrent",
      indexer: "SomeIndexer",
      seeders: 4,
      title: "Daft Punk - Discovery (2001) [FLAC]",
    }),
    false
  );
});

test("stripEditionSuffix strips ordinal anniversary and reissue tags", () => {
  assert.equal(stripEditionSuffix("Back To Black (20th Anniversary Edition)"), "Back To Black");
  assert.equal(stripEditionSuffix("OK Computer (25th Anniversary Super Deluxe)"), "OK Computer");
  assert.equal(stripEditionSuffix("1 (Remastered 2015)"), "1");
  assert.equal(stripEditionSuffix("Rumours - 35th Anniversary Deluxe Edition"), "Rumours");
  assert.equal(stripEditionSuffix("72 Seasons"), "72 Seasons");
  assert.equal(normalizeText("Lux Æterna"), "lux aeterna");
  assert.equal(normalizeText("Tool - Ænima"), "tool aenima");
});

function anniversaryAlbum() {
  const expanded: CanonicalAlbum = {
    id: "al-1122870082",
    deezerAlbumId: 1122870082,
    artistId: "ar-9052",
    deezerArtistId: 9052,
    artistName: "Amy Winehouse",
    title: "Back To Black (20th Anniversary Edition)",
    releaseDate: "2026-10-30",
    year: 2026,
    releaseType: "album",
    genres: ["Soul"],
    label: "Island",
    fans: 100000,
    durationSec: 6000,
    trackCount: 16,
    discCount: 2,
    coverXL: "",
    coverBig: "",
    curation: [],
    tracks: [
      { id: "tr-1", deezerTrackId: 1, disc: 1, trackNumber: 1, title: "Rehab", artistName: "Amy Winehouse", durationSec: 214, explicit: false, rank: 900000 },
      { id: "tr-2", deezerTrackId: 2, disc: 1, trackNumber: 2, title: "You Know I'm No Good", artistName: "Amy Winehouse", durationSec: 257, explicit: false, rank: 800000 },
      { id: "tr-3", deezerTrackId: 3, disc: 1, trackNumber: 3, title: "Me & Mr Jones", artistName: "Amy Winehouse", durationSec: 153, explicit: false, rank: 700000 },
      { id: "tr-4", deezerTrackId: 4, disc: 1, trackNumber: 4, title: "Just Friends", artistName: "Amy Winehouse", durationSec: 193, explicit: false, rank: 600000 },
      { id: "tr-5", deezerTrackId: 5, disc: 1, trackNumber: 5, title: "Back To Black", artistName: "Amy Winehouse", durationSec: 241, explicit: false, rank: 950000 },
      { id: "tr-6", deezerTrackId: 6, disc: 1, trackNumber: 6, title: "Love Is A Losing Game", artistName: "Amy Winehouse", durationSec: 155, explicit: false, rank: 850000 },
      { id: "tr-7", deezerTrackId: 7, disc: 1, trackNumber: 7, title: "Tears Dry On Their Own", artistName: "Amy Winehouse", durationSec: 186, explicit: false, rank: 820000 },
      { id: "tr-8", deezerTrackId: 8, disc: 1, trackNumber: 8, title: "Wake Up Alone", artistName: "Amy Winehouse", durationSec: 222, explicit: false, rank: 650000 },
      { id: "tr-9", deezerTrackId: 9, disc: 1, trackNumber: 9, title: "Some Unholy War", artistName: "Amy Winehouse", durationSec: 142, explicit: false, rank: 610000 },
      { id: "tr-10", deezerTrackId: 10, disc: 1, trackNumber: 10, title: "He Can Only Hold Her", artistName: "Amy Winehouse", durationSec: 166, explicit: false, rank: 600000 },
      { id: "tr-11", deezerTrackId: 11, disc: 2, trackNumber: 1, title: "Rehab (Demo Version)", artistName: "Amy Winehouse", durationSec: 210, explicit: false, rank: 300000 },
      { id: "tr-12", deezerTrackId: 12, disc: 2, trackNumber: 2, title: "Back To Black (Demo)", artistName: "Amy Winehouse", durationSec: 240, explicit: false, rank: 300000 },
      { id: "tr-13", deezerTrackId: 13, disc: 2, trackNumber: 3, title: "Love Is A Losing Game (Live)", artistName: "Amy Winehouse", durationSec: 160, explicit: false, rank: 300000 },
      { id: "tr-14", deezerTrackId: 14, disc: 2, trackNumber: 4, title: "Tears Dry (Live)", artistName: "Amy Winehouse", durationSec: 190, explicit: false, rank: 300000 },
      { id: "tr-15", deezerTrackId: 15, disc: 2, trackNumber: 5, title: "Valerie (Live)", artistName: "Amy Winehouse", durationSec: 220, explicit: false, rank: 300000 },
      { id: "tr-16", deezerTrackId: 16, disc: 2, trackNumber: 6, title: "Monkey Man", artistName: "Amy Winehouse", durationSec: 175, explicit: false, rank: 300000 },
    ],
  };

  return expanded;
}

test("matchAlbumReleaseFiles allows standard edition FLAC for expanded Anniversary editions", () => {
  const expanded = anniversaryAlbum();
  const standardFiles = expanded.tracks.slice(0, 10).map((t, i) => ({
    index: i,
    path: `Amy Winehouse - Back To Black/${String(i + 1).padStart(2, "0")} - ${t.title}.flac`,
    size: 25_000_000,
  }));
  const res = matchAlbumReleaseFiles(expanded, "Amy Winehouse - Back To Black (2006) [FLAC]", standardFiles, "flac_preferred");
  assert.equal(res.matched, true);
  assert.equal(res.partial, true);
  assert.equal(res.tracks["tr-1"].fileIndex, 0);
  assert.equal(res.tracks["tr-5"].fileIndex, 4);

  // Tiny 3-track sample is STILL rejected even on an Anniversary edition.
  const tiny = matchAlbumReleaseFiles(expanded, "Amy Winehouse - Back To Black [FLAC]", standardFiles.slice(0, 3), "flac_preferred");
  assert.equal(tiny.matched, false);
});

test("AlbumResolver probes cached Debrid FLAC before 6 Usenet RAR posts", () => {
  const album = sampleDiscoveryAlbum();
  const rarPosts: SourceCandidate[] = Array.from({ length: 6 }, (_, i) => ({
    title: `Daft Punk - Discovery (2001) [24BIT-96kHz WEB-FLAC] Release${i}`,
    indexer: "NinjaCentral",
    nzbUrl: `https://ninjacentral.co.za/getnzb/rar-${i}.nzb`,
    size: 1_200_000_000,
  }));
  const debridFlac: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [16bit FLAC]",
    indexer: "TorrentGalaxy",
    infoHash: "feedface1234567890abcdef1234567890abcdef",
    size: 420_000_000,
  };

  const probedRefs: string[] = [];
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [...rarPosts, debridFlac] };
      if (q.kind === "debrid_check") {
        return {
          candidates: (q.infoHashes || []).map((h) => ({ infoHash: h, cached: h === debridFlac.infoHash })),
        };
      }
      if (q.kind === "release_files") {
        const cand = q.candidate!;
        probedRefs.push(cand.infoHash || cand.nzbUrl || "");
        if (cand.infoHash === debridFlac.infoHash) {
          return {
            candidates: [
              {
                ...debridFlac,
                cached: true,
                files: album.tracks.map((t, idx) => ({
                  index: idx,
                  path: `${String(idx + 1).padStart(2, "0")} - ${t.title}.flac`,
                  size: 30_000_000,
                })),
              },
            ],
          };
        }
        return {
          candidates: [
            {
              ...cand,
              files: [{ index: 0, path: "Daft.Punk.part01.rar", size: 50_000_000 }],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 1) });
  assert.equal(res.pending, undefined);
  assert.ok(res.sources.length >= 1);
  assert.equal(res.sources[0].release?.candidate?.infoHash, debridFlac.infoHash);
  assert.equal(probedRefs[0], debridFlac.infoHash);
});

test("AlbumResolver deduplicates scene Usenet reposts and prefers unpacked P2P FLAC", () => {
  const album = sampleDiscoveryAlbum();
  const dupScene: SourceCandidate[] = Array.from({ length: 4 }, (_, i) => ({
    title: "Daft Punk-Discovery-24BIT-WEB-FLAC-2001-MOONBLOOD",
    indexer: "NinjaCentral",
    nzbUrl: `https://ninjacentral.co.za/getnzb/scene-${i}.nzb`,
    size: 1_200_000_000 + i * 1000,
  }));
  const p2pFlac: SourceCandidate = {
    title: "Daft Punk - Discovery 2001 [24Bit-48kHz] FLAC [PMEDIA]",
    indexer: "NinjaCentral",
    nzbUrl: "https://ninjacentral.co.za/getnzb/pmedia-unpacked.nzb",
    size: 900_000_000,
  };

  const probedUrls: string[] = [];
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [...dupScene, p2pFlac] };
      if (q.kind === "release_files") {
        const cand = q.candidate!;
        probedUrls.push(cand.nzbUrl || "");
        if (cand.nzbUrl === p2pFlac.nzbUrl) {
          return {
            candidates: [
              {
                ...p2pFlac,
                files: album.tracks.map((t, idx) => ({
                  index: idx,
                  path: `${String(idx + 1).padStart(2, "0")}. ${t.title}.flac`,
                  size: 32_000_000,
                })),
              },
            ],
          };
        }
        return {
          candidates: [
            {
              ...cand,
              files: [{ index: 0, path: "release.part01.rar", size: 50_000_000 }],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(res.pending, undefined);
  assert.equal(probedUrls[0], p2pFlac.nzbUrl);
  assert.equal(res.sources[0].release?.candidate?.nzbUrl, p2pFlac.nzbUrl);
  // All 4 identical scene titles deduplicated to at most 1 probe.
  assert.ok(probedUrls.filter((u) => u.includes("scene-")).length <= 1);
});

test("AlbumResolver uses usenet_check to drop dead and playbackFailed NZBs before offering", () => {
  const album = sampleDiscoveryAlbum();
  const deadFlac: SourceCandidate = {
    title: "Daft Punk - Discovery 2001 [24Bit-96kHz] FLAC [PMEDIA]",
    indexer: "NinjaCentral",
    nzbUrl: "https://ninjacentral.co.za/getnzb/dead-articles.nzb",
    size: 1_100_000_000,
  };
  const failedRar: SourceCandidate = {
    title: "Daft Punk-Discovery-24BIT-WEB-FLAC-2001-MOONBLOOD",
    indexer: "NinjaCentral",
    nzbUrl: "https://ninjacentral.co.za/getnzb/failed-rar.nzb",
    size: 1_200_000_000,
  };
  const healthyFlac: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "NZBgeek",
    nzbUrl: "https://api.nzbgeek.info/api?t=get&id=healthy123",
    size: 430_000_000,
  };

  const checkedUrls: string[] = [];
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [deadFlac, failedRar, healthyFlac] };
      if (q.kind === "release_files") {
        const cand = q.candidate!;
        if (cand.nzbUrl === failedRar.nzbUrl) {
          return { candidates: [{ ...cand, files: [{ index: 0, path: "album.part01.rar", size: 50_000_000 }] }] };
        }
        return {
          candidates: [
            {
              ...cand,
              files: album.tracks.map((t, idx) => ({
                index: idx,
                path: `${String(idx + 1).padStart(2, "0")} - ${t.title}.flac`,
                size: 30_000_000,
              })),
            },
          ],
        };
      }
      if (q.kind === "usenet_check") {
        const u = q.nzbUrl || q.candidate?.nzbUrl || "";
        checkedUrls.push(u);
        if (u === deadFlac.nzbUrl) {
          return {
            candidates: [
              {
                ...deadFlac,
                usenetCheck: { available: false, checked: 32, missing: 12, reason: "articles_missing" },
              },
            ],
          };
        }
        if (u === failedRar.nzbUrl) {
          return {
            candidates: [
              {
                ...failedRar,
                usenetCheck: {
                  available: false,
                  checked: 0,
                  missing: 1,
                  cached: true,
                  playbackFailed: true,
                  reason: "playback_article_missing",
                },
              },
            ],
          };
        }
        return {
          candidates: [
            {
              ...healthyFlac,
              usenetCheck: { available: true, checked: 32, missing: 0, cached: false },
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(res.pending, undefined);
  assert.equal(res.sources.length, 1);
  assert.equal(res.sources[0].release?.candidate?.nzbUrl, healthyFlac.nzbUrl);
  assert.ok(checkedUrls.includes(deadFlac.nzbUrl!));
  assert.ok(checkedUrls.includes(healthyFlac.nzbUrl!));
});

test("AlbumResolver degrades gracefully when usenet_check is unavailable or rate-limited and skips it in background jobs", () => {
  const album = sampleDiscoveryAlbum();
  const nzbFlac: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "NZBgeek",
    nzbUrl: "https://api.nzbgeek.info/api?t=get&id=compat123",
    size: 430_000_000,
  };

  let checkCalls = 0;
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [nzbFlac] };
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...nzbFlac,
              files: album.tracks.map((t, idx) => ({
                index: idx,
                path: `${String(idx + 1).padStart(2, "0")} - ${t.title}.flac`,
                size: 30_000_000,
              })),
            },
          ],
        };
      }
      if (q.kind === "usenet_check") {
        checkCalls++;
        throw new Error("rate_limited: 429");
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  // 1. Background job must never invoke usenet_check.
  const jobRes = resolver.runAlbumResolveJob({ item: trackItemFor(album, 0) });
  assert.equal(jobRes.verifiedCount, 1);
  assert.equal(checkCalls, 0);

  // 2. Interactive resolve tolerates host error/429 and still offers the verified release.
  cache.delete(albumCacheKey("al-302127"));
  const liveRes = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(liveRes.sources.length, 1);
  assert.equal(liveRes.sources[0].release?.candidate?.nzbUrl, nzbFlac.nzbUrl);
  assert.equal(checkCalls, 1);
});

test("classifyVideoQuality ranks 4K HDR > 1080p BluRay > 720p > DVD and respects 1080p_preferred", () => {
  const uhd = classifyVideoQuality("Stop.Making.Sense.1984.2160p.UHD.BluRay.HDR10.Atmos.x265", undefined, "uhd_preferred");
  const hd = classifyVideoQuality("Stop.Making.Sense.1984.1080p.BluRay.DTS-HD.MA.5.1.x264", undefined, "uhd_preferred");
  const p720 = classifyVideoQuality("Stop.Making.Sense.1984.720p.WEB-DL.x264", undefined, "uhd_preferred");
  const dvd = classifyVideoQuality("Stop.Making.Sense.1984.DVDRip.x264", undefined, "uhd_preferred");
  assert.equal(uhd.tier, "uhd");
  assert.equal(hd.tier, "1080p");
  assert.ok(uhd.points > hd.points && hd.points > p720.points && p720.points > dvd.points);

  const hdPref = classifyVideoQuality("Stop.Making.Sense.1984.1080p.BluRay.x264", undefined, "1080p_preferred");
  const uhdUnder1080 = classifyVideoQuality("Stop.Making.Sense.1984.2160p.BluRay.x265", undefined, "1080p_preferred");
  assert.ok(hdPref.points > uhdUnder1080.points);
});

test("preScoreConcertCandidate rejects audio-only rips, accepts acronym/BluRay+FLAC, and matches standalone titles", () => {
  const pulse = {
    artistName: "Pink Floyd",
    title: "P.U.L.S.E. Live at Earls Court",
    year: 1995,
    filmedYear: 1994,
    standaloneTitle: false,
  };
  // Audio-only FLAC must be rejected for video concerts!
  const audioOnly = preScoreConcertCandidate(
    { title: "Pink Floyd - P.U.L.S.E. (1995) [FLAC]", cached: true, size: 950_000_000 },
    pulse
  );
  assert.equal(audioOnly.accepted, false);

  // Blu-ray video release with FLAC 5.1 audio track must be ACCEPTED (and acronym P.U.L.S.E. == PULSE).
  const blurayWithFlac = preScoreConcertCandidate(
    { title: "Pink.Floyd.PULSE.1995.1080p.BluRay.FLAC.5.1.x264-GROUP", cached: true, size: 12_000_000_000 },
    pulse
  );
  assert.equal(blurayWithFlac.accepted, true);
  assert.ok(blurayWithFlac.score > 90);

  // Standalone theatrical concert film without artist name in release title must match!
  const sms = {
    artistName: "Talking Heads",
    title: "Stop Making Sense",
    year: 1984,
    filmedYear: 1983,
    standaloneTitle: true,
  };
  const smsUhd = preScoreConcertCandidate(
    { title: "Stop.Making.Sense.1984.2160p.UHD.BluRay.HDR.Atmos.x265", cached: true, size: 18_500_000_000 },
    sms
  );
  assert.equal(smsUhd.accepted, true);

  // Generic concert title without matching artist must be rejected!
  const wembley = {
    artistName: "Queen",
    title: "Live at Wembley Stadium",
    year: 1986,
    filmedYear: 1986,
    standaloneTitle: false,
  };
  const wrongArtist = preScoreConcertCandidate(
    { title: "Foo.Fighters.Live.at.Wembley.Stadium.2008.1080p.BluRay.x264", cached: true, size: 9_000_000_000 },
    wembley
  );
  assert.equal(wrongArtist.accepted, false);
});

test("matchConcertReleaseFiles picks main feature video and ignores samples, extras, and audio-only packs", () => {
  const mixed = matchConcertReleaseFiles("Stop.Making.Sense.1984.2160p.BluRay.x265", [
    { index: 0, path: "Stop Making Sense/Sample/sample.mkv", size: 80_000_000 },
    { index: 1, path: "Stop Making Sense/Extras/Bonus Interview.mkv", size: 650_000_000 },
    { index: 2, path: "Stop Making Sense/Stop.Making.Sense.1984.2160p.mkv", size: 16_400_000_000 },
    { index: 3, path: "Stop Making Sense/soundtrack.flac", size: 420_000_000 },
  ]);
  assert.equal(mixed.matched, true);
  assert.equal(mixed.file?.index, 2);
  assert.equal(mixed.quality.mime, "video/x-matroska");

  const audioPack = matchConcertReleaseFiles("Pink Floyd - Pulse", [
    { index: 0, path: "01 - Shine On.flac", size: 70_000_000 },
    { index: 1, path: "02 - Learning to Fly.flac", size: 55_000_000 },
  ]);
  assert.equal(audioPack.matched, false);
});

test("AlbumResolver resolves video concerts via concertNewznabCategories, drops dead Usenet, and caches verified MKV", () => {
  const curated = getCuratedConcertById("co-talking-heads-stop-making-sense")!;
  assert.ok(curated);
  const concertItem = buildConcertItem(curated);

  const audioDecoy: SourceCandidate = {
    title: "Talking Heads - Stop Making Sense (1984) [FLAC]",
    infoHash: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
    size: 520_000_000,
    cached: true,
  };
  const deadUsenet: SourceCandidate = {
    title: "Stop.Making.Sense.1984.2160p.UHD.BluRay.x265",
    indexer: "NZBgeek",
    nzbUrl: "https://api.nzbgeek.info/api?t=get&id=dead-concert",
    size: 19_000_000_000,
  };
  const cachedDebrid: SourceCandidate = {
    title: "Stop.Making.Sense.1984.1080p.BluRay.DTS-HD.MA.5.1.x264",
    infoHash: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
    size: 11_200_000_000,
  };

  let searchCalls = 0;
  let lastCategory = "";
  const searchQueries: SourceQuery[] = [];
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        searchCalls++;
        searchQueries.push(q);
        lastCategory = q.category || "";
        return { candidates: [audioDecoy, deadUsenet, cachedDebrid] };
      }
      if (q.kind === "debrid_check") {
        return { candidates: [{ infoHash: cachedDebrid.infoHash, cached: true }] };
      }
      if (q.kind === "release_files") {
        if (q.infoHash === cachedDebrid.infoHash) {
          return {
            candidates: [
              {
                ...cachedDebrid,
                cached: true,
                files: [
                  { index: 0, path: "Sample/sample.mkv", size: 60_000_000 },
                  { index: 1, path: "Stop.Making.Sense.1984.1080p.BluRay.mkv", size: 11_100_000_000 },
                ],
              },
            ],
          };
        }
        return {
          candidates: [
            {
              ...deadUsenet,
              files: [{ index: 0, path: "Stop.Making.Sense.1984.2160p.mkv", size: 18_900_000_000 }],
            },
          ],
        };
      }
      if (q.kind === "usenet_check") {
        return {
          candidates: [
            { ...deadUsenet, usenetCheck: { available: false, checked: 32, missing: 32, reason: "dmca" } },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const first = resolver.resolve({ item: concertItem });
  assert.equal(first.pending, undefined);
  assert.equal(lastCategory, "2000,2040,2045,3020,5000");
  assert.equal(searchQueries[0]?.firstResults, true);
  assert.equal(searchQueries[0]?.settleMs, 300);
  assert.equal(searchQueries[0]?.timeoutMs, 2500);
  assert.equal(first.sources.length, 1);
  assert.equal(first.sources[0].mime, "video/x-matroska");
  assert.equal(first.sources[0].release?.fileIndex, 1);
  assert.match(first.sources[0].label || "", /1080p.*Debrid/);

  // Second call hits KV cache with zero indexer searches.
  const callsAfterFirst = searchCalls;
  const second = resolver.resolve({ item: concertItem });
  assert.equal(second.sources.length, 1);
  assert.equal(searchCalls, callsAfterFirst);
});

test("isHostFaultOrAbort propagates fatal lifecycle faults and allows non-fatal structured faults (like usenet_check invalid_input) to degrade cleanly", () => {
  // Fatal faults MUST propagate.
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"timeout","message":"timed out"}')), true);
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"governance","message":"budget"}')), true);
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"aborted","message":"stop"}')), true);
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"deadline_exceeded","message":"deadline"}')), true);
  assert.equal(isHostFaultOrAbort(new Error("__ETHER_FAULT__")), true);
  assert.equal(isHostFaultOrAbort(Object.assign(new Error("aborted"), { name: "AbortError" })), true);

  // Non-fatal host faults MUST be catchable so optional queries (usenet_check, enrichment) degrade gracefully.
  assert.equal(
    isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"invalid_input","message":"unknown source query kind \\"usenet_check\\""}')),
    false
  );
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"rate_limited","message":"429"}')), false);
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"host_error","message":"dns failed"}')), false);
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"upstream","message":"503"}')), false);
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"check_dependency","message":"offline"}')), false);

  // End-to-end check: concert Usenet resolve survives Ether throwing __ETHER_FAULT__ invalid_input on usenet_check.
  const kv = new Map<string, string>();
  const env: HostEnv = {
    now: () => 20_000,
    log: () => {},
    kv: {
      get: (k) => kv.get(k) ?? null,
      put: (k, v) => { kv.set(k, v); },
      delete: (k) => { kv.delete(k); },
      list: (p = "") => Array.from(kv.keys()).filter((k) => k.startsWith(p)),
    },
    http: { fetch: () => ({ status: 200, headers: {}, body: "{}" }) },
    settings: { get: () => ({}) },
    sources: {
      resolve: (q: SourceQuery) => {
        if (q.kind === "indexer_search") {
          return {
            candidates: [
              {
                id: "nzb-c1",
                title: "Talking.Heads.Stop.Making.Sense.1984.1080p.BluRay.x264-GRP",
                protocol: "usenet",
                nzbUrl: "https://indexer.example/nzb/c1",
                indexer: "NZBgeek",
                size: 8_200_000_000,
                seeders: 0,
                cached: false,
              },
            ],
          };
        }
        if (q.kind === "usenet_check") {
          const e = new Error('__ETHER_FAULT__{"code":"invalid_input","message":"unknown source query kind \\"usenet_check\\""}');
          (e as { code?: string }).code = "invalid_input";
          throw e;
        }
        if (q.kind === "release_files") {
          return {
            candidates: [
              {
                id: "nzb-c1",
                nzbUrl: "https://indexer.example/nzb/c1",
                files: [
                  { index: 0, path: "Talking.Heads.Stop.Making.Sense.1984.1080p.BluRay.mkv", size: 8_100_000_000 },
                ],
              },
            ],
          };
        }
        return { candidates: [] };
      },
    },
  };
  const cache = new KVCache(env);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({
    item: {
      id: "co-talking-heads-stop-making-sense-1984",
      level: "concert",
      parentId: "ar-230",
      title: "Stop Making Sense",
      year: 1984,
      fields: { artist: "Talking Heads", venue: "Pantages Theatre, Hollywood", imdbId: "tt0088178" },
    },
  });
  assert.equal(res.sources.length, 1);
  assert.equal(res.sources[0].mime, "video/x-matroska");
  assert.equal(res.sources[0].release?.candidate?.nzbUrl, "https://indexer.example/nzb/c1");
});

test("Issue #753: RAR/ZIP archive with release_files.members expands exact inner member path into fileHint only", () => {
  const album: CanonicalAlbum = {
    id: "al-753001",
    deezerAlbumId: 753001,
    artistId: "ar-259",
    deezerArtistId: 259,
    artistName: "Michael Jackson",
    title: "HIStory: Past, Present and Future, Book I",
    releaseDate: "1995-06-16",
    year: 1995,
    releaseType: "album",
    genres: ["Pop"],
    label: "Epic",
    fans: 1_200_000,
    durationSec: 1200,
    trackCount: 4,
    discCount: 2,
    coverXL: "",
    coverBig: "",
    curation: [],
    tracks: [
      { id: "tr-7531", deezerTrackId: 7531, title: "Billie Jean", disc: 1, trackNumber: 1, durationSec: 294, explicit: false, artistName: "Michael Jackson" },
      { id: "tr-7532", deezerTrackId: 7532, title: "Beat It", disc: 1, trackNumber: 2, durationSec: 258, explicit: false, artistName: "Michael Jackson" },
      { id: "tr-7533", deezerTrackId: 7533, title: "Scream (feat. Janet Jackson)", disc: 2, trackNumber: 1, durationSec: 278, explicit: false, artistName: "Michael Jackson" },
      { id: "tr-7534", deezerTrackId: 7534, title: "They Don't Care About Us", disc: 2, trackNumber: 2, durationSec: 284, explicit: false, artistName: "Michael Jackson" },
    ],
  };

  const rarCand: SourceCandidate = {
    title: "Michael.Jackson-HIStory.Past.Present.and.Future.Book.I-1995-FLAC-GRP",
    nzbUrl: "https://indexer.example/nzb/mj-rar",
    indexer: "NZBgeek",
    size: 160_000_000,
  };

  const zipCand: SourceCandidate = {
    title: "Michael.Jackson-HIStory.Past.Present.and.Future.Book.I-1995-MP3-320-GRP",
    nzbUrl: "https://indexer.example/nzb/mj-zip",
    indexer: "NZBgeek",
    size: 48_000_000,
  };

  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        return { candidates: [rarCand, zipCand] };
      }
      if (q.kind === "usenet_check") {
        return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
      }
      if (q.kind === "release_files") {
        if (q.candidate?.nzbUrl === rarCand.nzbUrl) {
          return {
            candidates: [
              {
                ...rarCand,
                files: [
                  { index: 0, path: "release.nfo", size: 1200 },
                  {
                    index: 1,
                    path: "mj-history.part01.rar",
                    size: 80_000_000,
                    members: [
                      { index: 0, path: "CD1/01 - Michael Jackson - Billie Jean.flac", size: 32_000_000, stored: true },
                      { index: 1, path: "CD1/02 - Michael Jackson - Beat It.flac", size: 28_000_000, stored: true },
                      { index: 2, path: "CD2/01 - Michael Jackson - Scream.flac", size: 31_000_000, stored: true },
                      { index: 3, path: "CD2/02 - Michael Jackson - They Don't Care About Us.flac", size: 33_000_000, stored: true },
                      { index: 4, path: "cover.jpg", size: 250_000, stored: true },
                    ],
                  },
                  { index: 2, path: "mj-history.part02.rar", size: 80_000_000 },
                ],
              },
            ],
          };
        }
        return {
          candidates: [
            {
              ...zipCand,
              files: [
                {
                  index: 0,
                  path: "mj-history-mp3.zip",
                  size: 48_000_000,
                  members: [
                    { index: 0, path: "Disc 1/01. Billie Jean.mp3", size: 11_700_000, stored: false },
                    { index: 1, path: "Disc 1/02. Beat It.mp3", size: 10_300_000, stored: false },
                    { index: 2, path: "Disc 2/01. Scream.mp3", size: 11_100_000, stored: false },
                    { index: 3, path: "Disc 2/02. They Don't Care About Us.mp3", size: 11_400_000, stored: false },
                  ],
                },
              ],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-753001", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 3) });
  assert.equal(res.sources.length, 1, "fast-finishes after verifying full-coverage lossless Usenet archive");

  // First source: FLAC RAR expanded archive member -> exact inner member path as fileHint ONLY.
  const s0 = res.sources[0];
  assert.equal(s0.mime, "audio/flac");
  assert.match(s0.label || "", /FLAC.*Usenet Archive/);
  assert.equal(s0.release?.fileHint, "CD2/02 - Michael Jackson - They Don't Care About Us.flac");
  assert.equal(s0.release?.fileIndex, undefined, "archive member must NOT set outer fileIndex");
  assert.equal(s0.release?.file, undefined, "archive member must NOT set outer file");
  assert.equal(s0.release?.track, undefined, "exact member match uses fileHint, not fallback track");

  // Failover to second source: MP3 ZIP expanded archive member -> exact inner member path as fileHint ONLY.
  const failover = resolver.resolve({
    item: trackItemFor(album, 3),
    client: { exclude: [s0.id] },
  });
  assert.equal(failover.sources.length, 1);
  const s1 = failover.sources[0];
  assert.equal(s1.mime, "audio/mpeg");
  assert.equal(s1.release?.fileHint, "Disc 2/02. They Don't Care About Us.mp3");
  assert.equal(s1.release?.fileIndex, undefined);
  assert.equal(s1.release?.file, undefined);
});

test("Issue #753: archive fallback without release_files.members sends structured release.track and omits synthetic fileHint", () => {
  const album: CanonicalAlbum = {
    id: "al-753002",
    deezerAlbumId: 753002,
    artistId: "ar-259",
    deezerArtistId: 259,
    artistName: "Michael Jackson",
    title: "HIStory: Past, Present and Future, Book I",
    releaseDate: "1995-06-16",
    year: 1995,
    releaseType: "album",
    genres: ["Pop"],
    label: "Epic",
    fans: 1_200_000,
    durationSec: 1200,
    trackCount: 3,
    discCount: 2,
    coverXL: "",
    coverBig: "",
    curation: [],
    tracks: [
      { id: "tr-7541", deezerTrackId: 7541, title: "Billie Jean", disc: 1, trackNumber: 1, durationSec: 294, explicit: false, artistName: "Michael Jackson" },
      { id: "tr-7542", deezerTrackId: 7542, title: "Scream (feat. Janet Jackson)", disc: 2, trackNumber: 1, durationSec: 278, explicit: false, artistName: "Michael Jackson" },
      { id: "tr-7543", deezerTrackId: 7543, title: "They Don't Care About Us (2011 Remastered)", disc: 2, trackNumber: 3, durationSec: 284, explicit: false, artistName: "Michael Jackson" },
    ],
  };

  const unexpandedRar: SourceCandidate = {
    title: "Michael.Jackson-HIStory.Past.Present.and.Future.Book.I-1995-FLAC-FALLBACK",
    nzbUrl: "https://indexer.example/nzb/mj-rar-nomembers",
    indexer: "NZBgeek",
    size: 150_000_000,
  };

  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [unexpandedRar] };
      if (q.kind === "usenet_check") {
        return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 3, missing: 0 } }] };
      }
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...unexpandedRar,
              files: [
                { index: 0, path: "mj-history.part01.rar", size: 75_000_000 },
                { index: 1, path: "mj-history.part02.rar", size: 75_000_000 },
              ],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-753002", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 2) });
  assert.equal(res.sources.length, 1);
  const rel = res.sources[0].release;
  assert.ok(rel);
  assert.equal(rel.fileHint, undefined, "archive fallback must NOT send synthetic fileHint");
  assert.equal(rel.fileIndex, undefined, "archive fallback must NOT send fileIndex");
  assert.equal(rel.file, undefined, "archive fallback must NOT send file");
  assert.deepEqual(rel.track, {
    disc: 2,
    number: 3,
    title: "They Don't Care About Us",
  });
});

test("Issue #753: archive with expanded audio members of a wrong album is rejected without archive fallback", () => {
  const album: CanonicalAlbum = {
    id: "al-753003",
    deezerAlbumId: 753003,
    artistId: "ar-27",
    deezerArtistId: 27,
    artistName: "Daft Punk",
    title: "Discovery",
    releaseDate: "2001-03-12",
    year: 2001,
    releaseType: "album",
    genres: ["Electronic"],
    label: "Virgin",
    fans: 1_500_000,
    durationSec: 1200,
    trackCount: 3,
    discCount: 1,
    coverXL: "",
    coverBig: "",
    curation: [],
    tracks: [
      { id: "tr-7551", deezerTrackId: 7551, title: "One More Time", disc: 1, trackNumber: 1, durationSec: 320, explicit: false, artistName: "Daft Punk" },
      { id: "tr-7552", deezerTrackId: 7552, title: "Aerodynamic", disc: 1, trackNumber: 2, durationSec: 212, explicit: false, artistName: "Daft Punk" },
      { id: "tr-7553", deezerTrackId: 7553, title: "Digital Love", disc: 1, trackNumber: 3, durationSec: 298, explicit: false, artistName: "Daft Punk" },
    ],
  };

  const wrongArchive: SourceCandidate = {
    title: "Daft.Punk-Discovery-2001-FLAC-MISLABELED",
    nzbUrl: "https://indexer.example/nzb/dp-wrong-rar",
    indexer: "NZBgeek",
    size: 140_000_000,
  };

  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [wrongArchive] };
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...wrongArchive,
              files: [
                {
                  index: 0,
                  path: "dp.part01.rar",
                  size: 70_000_000,
                  members: [
                    { index: 0, path: "01 - Completely Different Song A.flac", size: 30_000_000 },
                    { index: 1, path: "02 - Unrelated Track B.flac", size: 28_000_000 },
                    { index: 2, path: "03 - Another Artist Song C.flac", size: 29_000_000 },
                    { index: 3, path: "04 - Fourth Track D.flac", size: 31_000_000 },
                    { index: 4, path: "05 - Fifth Track E.flac", size: 30_000_000 },
                    { index: 5, path: "06 - Sixth Track F.flac", size: 30_000_000 },
                  ],
                },
                { index: 1, path: "dp.part02.rar", size: 70_000_000 },
              ],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-753003", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(res.sources.length, 0, "mislabeled archive whose expanded members failed matching must not fall back");
});

test("Issue #753: expandReleaseFiles handles split archives and matchConcertReleaseFiles expands RAR video members", () => {
  const expanded = expandReleaseFiles([
    { index: 0, path: "concert.nfo", size: 900 },
    {
      index: 1,
      path: "concert.part01.rar",
      size: 4_000_000_000,
      members: [
        { index: 0, path: "Stop.Making.Sense.1984.1080p.BluRay.mkv", size: 8_200_000_000, stored: true },
        { index: 1, path: "sample.mkv", size: 60_000_000, stored: true },
      ],
    },
    { index: 2, path: "concert.part02.rar", size: 4_200_000_000 },
  ]);
  assert.equal(expanded.length, 4);
  assert.equal(expanded[1].isArchiveMember, true);
  assert.equal(expanded[1].path, "Stop.Making.Sense.1984.1080p.BluRay.mkv");

  const match = matchConcertReleaseFiles(
    "Stop.Making.Sense.1984.1080p.BluRay.x264-GRP",
    [
      {
        index: 0,
        path: "concert.part01.rar",
        size: 4_000_000_000,
        members: [
          { index: 0, path: "Stop.Making.Sense.1984.1080p.BluRay.mkv", size: 8_200_000_000, stored: true },
        ],
      },
    ],
    "uhd_preferred"
  );
  assert.equal(match.matched, true);
  assert.equal(match.file?.isArchiveMember, true);
  assert.equal(match.file?.path, "Stop.Making.Sense.1984.1080p.BluRay.mkv");

  const th = buildArchiveTrackHint({
    id: "tr-1",
    deezerTrackId: 1,
    title: "Song Name (2020 Remaster) (feat. Guest)",
    disc: 1,
    trackNumber: 5,
    durationSec: 210,
    explicit: false,
    artistName: "Artist",
  });
  assert.deepEqual(th, { disc: 1, number: 5, title: "Song Name" });
});

test("Issue #753: multi-volume RAR with partial volume-1 members falls back to structured release.track", () => {
  const album: CanonicalAlbum = {
    id: "al-753004",
    deezerAlbumId: 753004,
    artistId: "ar-27",
    deezerArtistId: 27,
    artistName: "Daft Punk",
    title: "Discovery",
    releaseDate: "2001-03-12",
    year: 2001,
    releaseType: "album",
    genres: ["Electronic"],
    label: "Virgin",
    fans: 1_500_000,
    durationSec: 1200,
    trackCount: 4,
    discCount: 1,
    coverXL: "",
    coverBig: "",
    curation: [],
    tracks: [
      { id: "tr-7561", deezerTrackId: 7561, title: "One More Time", disc: 1, trackNumber: 1, durationSec: 320, explicit: false, artistName: "Daft Punk" },
      { id: "tr-7562", deezerTrackId: 7562, title: "Aerodynamic", disc: 1, trackNumber: 2, durationSec: 212, explicit: false, artistName: "Daft Punk" },
      { id: "tr-7563", deezerTrackId: 7563, title: "Digital Love", disc: 1, trackNumber: 3, durationSec: 298, explicit: false, artistName: "Daft Punk" },
      { id: "tr-7564", deezerTrackId: 7564, title: "Harder, Better, Faster, Stronger", disc: 1, trackNumber: 4, durationSec: 224, explicit: false, artistName: "Daft Punk" },
    ],
  };

  const multiRar: SourceCandidate = {
    title: "Daft.Punk-Discovery-2001-FLAC-MULTIVOL",
    nzbUrl: "https://indexer.example/nzb/dp-multivol-rar",
    indexer: "NZBgeek",
    size: 160_000_000,
  };

  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [multiRar] };
      if (q.kind === "usenet_check") {
        return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 6, missing: 0 } }] };
      }
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...multiRar,
              files: [
                {
                  index: 0,
                  path: "dp.part01.rar",
                  size: 50_000_000,
                  members: [
                    // Only first 2 tracks visible in volume 1 (partialRARMembers)
                    { index: 0, path: "01 - One More Time.flac", size: 32_000_000, stored: true },
                    { index: 1, path: "02 - Aerodynamic.flac", size: 22_000_000, stored: true },
                  ],
                },
                { index: 1, path: "dp.part02.rar", size: 50_000_000 },
                { index: 2, path: "dp.part03.rar", size: 60_000_000 },
              ],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-753004", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  // Track 4 lives in part03.rar -> must fall back cleanly to structured release.track (not drop release!)
  const res = resolver.resolve({ item: trackItemFor(album, 3) });
  assert.equal(res.sources.length, 1);
  assert.equal(res.sources[0].release?.fileHint, undefined);
  assert.deepEqual(res.sources[0].release?.track, {
    disc: 1,
    number: 4,
    title: "Harder, Better, Faster, Stronger",
  });
});

test("0.2.5: Real-Debrid/AllDebrid unconfirmed torrent (debrid_check cached=false) still probes release_files and verifies album tracks", () => {
  const album: CanonicalAlbum = {
    ...sampleDiscoveryAlbum(),
    id: "al-900101",
    deezerAlbumId: 900101,
    trackCount: 2,
    deezerArtistId: 27,
    artistName: "Daft Punk",
    title: "Discovery",
    year: 2001,
    releaseDate: "2001-03-07",
    releaseType: "album",
    genres: ["Electronic"],
    durationSec: 600,
    fans: 1_500_000,
    discCount: 1,
    tracks: [
      { id: "tr-9001", deezerTrackId: 9001, title: "One More Time", disc: 1, trackNumber: 1, durationSec: 320, explicit: false, artistName: "Daft Punk" },
      { id: "tr-9002", deezerTrackId: 9002, title: "Aerodynamic", disc: 1, trackNumber: 2, durationSec: 212, explicit: false, artistName: "Daft Punk" },
    ],
  };

  const torrentCand: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    infoHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    magnet: "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    indexer: "The Pirate Bay",
    seeders: 42,
    size: 420_000_000,
  };

  let releaseFilesCalled = 0;
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [torrentCand] };
      // Simulate Real-Debrid / AllDebrid / Debrid-Link: bulk CheckCached unsupported -> cached=false.
      if (q.kind === "debrid_check") {
        return { candidates: [{ infoHash: torrentCand.infoHash, cached: false }] };
      }
      if (q.kind === "release_files") {
        releaseFilesCalled++;
        // Ether 0.3.19 ListReleaseFiles acquires on-demand and returns cached=true + complete files.
        return {
          candidates: [
            {
              ...torrentCand,
              cached: true,
              files: [
                { index: 0, path: "Daft Punk - Discovery/01 - One More Time.flac", size: 36_000_000 },
                { index: 1, path: "Daft Punk - Discovery/02 - Aerodynamic.flac", size: 24_000_000 },
              ],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-900101", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 1) });
  assert.equal(releaseFilesCalled, 1, "must probe release_files on top unconfirmed torrent when debrid_check has 0 hits");
  assert.equal(res.sources.length, 1);
  assert.equal(res.sources[0].mime, "audio/flac");
  assert.equal(res.sources[0].release?.fileIndex, 1);
  assert.equal(res.sources[0].release?.file, "Daft Punk - Discovery/02 - Aerodynamic.flac");
  assert.equal(res.sources[0].release?.candidate?.cached, true);
});

test("0.2.5: cached Debrid torrent with empty file listing falls back to structured release.track; confirmed uncached is dropped", () => {
  const album: CanonicalAlbum = {
    ...sampleDiscoveryAlbum(),
    id: "al-900102",
    deezerAlbumId: 900102,
    trackCount: 2,
    deezerArtistId: 27,
    artistName: "Daft Punk",
    title: "Discovery",
    year: 2001,
    releaseDate: "2001-03-07",
    releaseType: "album",
    genres: ["Electronic"],
    durationSec: 600,
    fans: 1_500_000,
    discCount: 1,
    tracks: [
      { id: "tr-9011", deezerTrackId: 9011, title: "One More Time", disc: 1, trackNumber: 1, durationSec: 320, explicit: false, artistName: "Daft Punk" },
      { id: "tr-9012", deezerTrackId: 9012, title: "Aerodynamic", disc: 1, trackNumber: 2, durationSec: 212, explicit: false, artistName: "Daft Punk" },
    ],
  };

  const cachedNoFiles: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    infoHash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    magnet: "magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    indexer: "1337x",
    seeders: 30,
    size: 400_000_000,
  };
  const trulyUncached: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [MP3 320]",
    infoHash: "cccccccccccccccccccccccccccccccccccccccc",
    magnet: "magnet:?xt=urn:btih:cccccccccccccccccccccccccccccccccccccccc",
    indexer: "1337x",
    seeders: 15,
    size: 130_000_000,
  };

  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [cachedNoFiles, trulyUncached] };
      if (q.kind === "debrid_check") {
        return {
          candidates: [
            { infoHash: cachedNoFiles.infoHash, cached: false },
            { infoHash: trulyUncached.infoHash, cached: false },
          ],
        };
      }
      if (q.kind === "release_files") {
        if (q.infoHash === cachedNoFiles.infoHash) {
          return { candidates: [{ ...cachedNoFiles, cached: true, files: [] }] };
        }
        return { candidates: [{ ...trulyUncached, cached: false, files: [] }] };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-900102", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(res.sources.length, 1, "only cached Debrid fallback should be emitted; confirmed uncached dropped");
  assert.equal(res.sources[0].release?.candidate?.infoHash, cachedNoFiles.infoHash);
  assert.equal(res.sources[0].release?.fileHint, undefined);
  assert.deepEqual(res.sources[0].release?.track, { disc: 1, number: 1, title: "One More Time" });
});

test("0.2.5: Real-Debrid/AllDebrid unconfirmed concert torrent probes release_files and verifies MKV", () => {
  const concertCand: SourceCandidate = {
    title: "Daft Punk - Alive 2007 (2007) 1080p BluRay x264",
    infoHash: "dddddddddddddddddddddddddddddddddddddddd",
    magnet: "magnet:?xt=urn:btih:dddddddddddddddddddddddddddddddddddddddd",
    indexer: "1337x",
    seeders: 25,
    size: 8_500_000_000,
  };
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [concertCand] };
      if (q.kind === "debrid_check") return { candidates: [{ infoHash: concertCand.infoHash, cached: false }] };
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...concertCand,
              cached: true,
              files: [{ index: 0, path: "Daft.Punk.Alive.2007.1080p.BluRay.mkv", size: 8_400_000_000 }],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({
    item: {
      id: "co-daft-punk-alive-2007",
      level: "concert",
      parentId: "ar-27",
      title: "Alive 2007",
      year: 2007,
      playable: true,
      fields: { artistName: "Daft Punk", duration: 5100 },
      hints: { artistName: "Daft Punk", durationSec: 5100 },
    },
  });
  assert.equal(res.sources.length, 1);
  assert.equal(res.sources[0].release?.file, "Daft.Punk.Alive.2007.1080p.BluRay.mkv");
  assert.equal(res.sources[0].release?.candidate?.cached, true);
});

test("0.2.5: single-volume archive with inspected non-audio members is rejected without archive fallback", () => {
  const album: CanonicalAlbum = {
    ...sampleDiscoveryAlbum(),
    id: "al-900103",
    deezerAlbumId: 900103,
    trackCount: 1,
    deezerArtistId: 27,
    artistName: "Daft Punk",
    title: "Discovery",
    year: 2001,
    releaseDate: "2001-03-07",
    releaseType: "album",
    genres: ["Electronic"],
    durationSec: 600,
    fans: 1_500_000,
    discCount: 1,
    tracks: [
      { id: "tr-9021", deezerTrackId: 9021, title: "One More Time", disc: 1, trackNumber: 1, durationSec: 320, explicit: false, artistName: "Daft Punk" },
    ],
  };

  const scansOnlyZip: SourceCandidate = {
    title: "Daft.Punk-Discovery-2001-FLAC-SCANS",
    nzbUrl: "https://indexer.example/nzb/dp-scans",
    indexer: "NZBgeek",
    size: 80_000_000,
  };

  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [scansOnlyZip] };
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...scansOnlyZip,
              files: [
                {
                  index: 0,
                  path: "booklet.zip",
                  size: 80_000_000,
                  members: [
                    { index: 0, path: "Booklet/Page01.jpg", size: 40_000_000, stored: true },
                    { index: 1, path: "Booklet/Page02.jpg", size: 40_000_000, stored: true },
                  ],
                },
              ],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-900103", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(res.sources.length, 0, "single-volume archive with inspected non-audio members must be rejected");
});

test("0.2.5: KVCache auto-evicts low-priority dz:* entries on quota_exceeded and sweepLegacyBloat purges <=0.2.4 bloat", () => {
  const store = new Map<string, string>();
  const now = 1_700_000_000_000;
  let maxKeys = 5;

  const env: HostEnv = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k) => store.get(k) ?? null,
      put: (k, v) => {
        if (!store.has(k) && store.size >= maxKeys) {
          throw new Error('__ETHER_FAULT__{"code":"quota_exceeded","message":"kv quota exceeded"}');
        }
        store.set(k, v);
      },
      delete: (k) => { store.delete(k); },
      list: (prefix = "") => Array.from(store.keys()).filter((k) => k.startsWith(prefix)),
    },
    http: { fetch: () => ({ status: 404, body: "" }) },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({ candidates: [] }) },
  };

  // Fill store to quota with legacy & bulky dz:* entries + 1 protected alb_rel_v6 key.
  store.set("alb_rel_v5:al-1", JSON.stringify({ v: {}, e: now + 60_000 }));
  store.set("dz:album:123", JSON.stringify({ v: { big: "x".repeat(500) }, e: now + 60_000 }));
  store.set("dz:artist:27:albums:p:0:100", JSON.stringify({ v: { data: [] }, e: now + 60_000 }));
  store.set("dz:search:ar:daft:8", JSON.stringify({ v: { data: [] }, e: now + 60_000 }));
  store.set("alb_rel_v6:al-keep", JSON.stringify({ v: { keep: true }, e: now + 60_000 }));

  const cache = new KVCache(env);
  // 1. Writing a new alb_rel_v6 key while at quota must auto-evict low-priority bloat and succeed!
  cache.set("alb_rel_v6:al-new", { ok: true }, 60_000);
  assert.ok(store.has("alb_rel_v6:al-new"), "new alb_rel_v6 write must succeed after quota auto-eviction");
  assert.ok(store.has("alb_rel_v6:al-keep"), "existing alb_rel_v6 entry must be preserved");

  // 2. sweepLegacyBloat cleans remaining legacy prefixes + bulky dz:* keys while keeping album_v2 & alb_rel_v6.
  maxKeys = 50;
  store.set("album_meta:al-old", JSON.stringify({ v: {}, e: now + 60_000 }));
  store.set("alb_stage_v4:al-old", JSON.stringify({ v: {}, e: now + 60_000 }));
  store.set("concert_rel_v1:co-old", JSON.stringify({ v: {}, e: now + 60_000 }));
  store.set("dz:album:999", JSON.stringify({ v: {}, e: now + 60_000 }));
  store.set("dz:artist:27:albums:p:100:100", JSON.stringify({ v: {}, e: now + 60_000 }));
  store.set("album_v2:al-keep", JSON.stringify({ v: { keep: true }, e: now + 60_000 }));

  const deleted = cache.sweepLegacyBloat(50);
  assert.ok(deleted >= 5, `expected >= 5 legacy/bloat keys swept, got ${deleted}`);
  assert.equal(store.has("album_meta:al-old"), false);
  assert.equal(store.has("alb_stage_v4:al-old"), false);
  assert.equal(store.has("concert_rel_v1:co-old"), false);
  assert.equal(store.has("dz:album:999"), false);
  assert.equal(store.has("dz:artist:27:albums:p:100:100"), false);
  assert.equal(store.has("album_v2:al-keep"), true);
  assert.equal(store.has("alb_rel_v6:al-keep"), true);
  assert.equal(store.has("alb_rel_v6:al-new"), true);
});

test("0.2.6: stops at the first query that yields a well-matched release and skips strictly narrower variants on 0 results", () => {
  assert.equal(isStrictlyNarrowerQuery("Daft Punk Discovery", "Daft Punk Discovery 2001"), true);
  assert.equal(isStrictlyNarrowerQuery("Stop Making Sense 1984", "Talking Heads Stop Making Sense"), false);

  const album = sampleDiscoveryAlbum();
  const singleFlac: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    nzbUrl: "https://althub.test/api?t=get&id=1",
    indexer: "altHUB",
    size: 130_000_000,
  };
  const backupFlac: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [WEB FLAC] Alt",
    nzbUrl: "https://althub.test/api?t=get&id=2",
    indexer: "altHUB",
    size: 135_000_000,
  };

  // 1. Even a SINGLE well-matched release on query #1 stops immediately (no year variant #2)
  //    AND Usenet fast-finishes after verifying 1 full-coverage FLAC (no 2nd FetchNZB).
  const searchQueries: string[] = [];
  const probedNzbs: string[] = [];
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        searchQueries.push(q.query || "");
        return { candidates: [singleFlac, backupFlac] };
      }
      if (q.kind === "release_files") {
        probedNzbs.push(q.candidate?.nzbUrl || "");
        return {
          candidates: [
            {
              ...q.candidate!,
              files: album.tracks.map((t, i) => ({
                index: i,
                path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`,
                size: 30_000_000,
              })),
            },
          ],
        };
      }
      if (q.kind === "usenet_check") {
        return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(res.sources.length, 1);
  assert.deepEqual(searchQueries, ["Daft Punk Discovery"], "must stop after query #1 when well-matched release found");
  assert.equal(probedNzbs.length, 1, "Usenet-only user must stop after 1 verified full-coverage FLAC FetchNZB");

  // 2. When query #1 returns 0 results, strictly narrower year variant #2 must be skipped.
  const emptyQueries: string[] = [];
  const { env: envEmpty } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        emptyQueries.push(q.query || "");
        return { candidates: [] };
      }
      return { candidates: [] };
    },
  });
  const cacheEmpty = new KVCache(envEmpty);
  cacheEmpty.set("album_v2:al-302127", album, 60_000);
  const resEmpty = new AlbumResolver(
    envEmpty,
    cacheEmpty,
    new MusicCatalog(envEmpty, cacheEmpty, new DeezerClient(envEmpty, cacheEmpty), new MusicBrainzClient(envEmpty, cacheEmpty), settings),
    settings
  ).resolve({ item: trackItemFor(album, 0) });
  assert.equal(resEmpty.sources.length, 0);
  assert.deepEqual(emptyQueries, ["Daft Punk Discovery"], "must not run narrower year variant when broader query returned 0 results");

  // 3. When query #1 returns ONLY noisy non-matching releases, sequentially fall back to year variant #2.
  const noisyQueries: string[] = [];
  const { env: envNoisy } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        noisyQueries.push(q.query || "");
        if (q.query === "Daft Punk Discovery") {
          return {
            candidates: [
              { title: "Daft Punk - Greatest Hits (2010) [FLAC]", nzbUrl: "https://althub.test/gh.nzb", indexer: "altHUB", size: 200_000_000 },
            ],
          };
        }
        return { candidates: [singleFlac] };
      }
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...singleFlac,
              files: album.tracks.map((t, i) => ({
                index: i,
                path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`,
                size: 30_000_000,
              })),
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });
  const cacheNoisy = new KVCache(envNoisy);
  cacheNoisy.set("album_v2:al-302127", album, 60_000);
  const resNoisy = new AlbumResolver(
    envNoisy,
    cacheNoisy,
    new MusicCatalog(envNoisy, cacheNoisy, new DeezerClient(envNoisy, cacheNoisy), new MusicBrainzClient(envNoisy, cacheNoisy), settings),
    settings
  ).resolve({ item: trackItemFor(album, 0) });
  assert.equal(resNoisy.sources.length, 1);
  assert.deepEqual(noisyQueries, ["Daft Punk Discovery", "Daft Punk Discovery 2001"]);
});

test("0.2.6: negative results are cached per album for 30m (empty) / 60m (unmatched) and survive exclude retries", () => {
  const album = sampleDiscoveryAlbum();
  let now = 1_760_000_000_000;
  let emptySearches = 0;
  const kvMap = new Map<string, string>();
  const env: HostEnv = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k) => kvMap.get(k) ?? null,
      put: (k, v) => { kvMap.set(k, v); },
      delete: (k) => { kvMap.delete(k); },
      list: (p = "") => Array.from(kvMap.keys()).filter((k) => k.startsWith(p)),
    },
    http: { fetch: () => ({ status: 404, body: "" }) },
    settings: { get: () => ({}) },
    sources: {
      resolve: (q) => {
        if (q.kind === "indexer_search") {
          emptySearches++;
          return {
            candidates: [],
            indexers: [
              { status: "answered", results: 0 },
              { status: "error", error: "category_unsupported" },
            ],
          };
        }
        return { candidates: [] };
      },
    },
  };
  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 24 * 60 * 60 * 1000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const r1 = resolveUntilAnswered(resolver, trackItemFor(album, 0));
  assert.equal(r1.pending, undefined);
  assert.equal(r1.sources.length, 0);
  assert.equal(cache.get<CachedAlbumResolution>(albumCacheKey(album.id))?.expiresAt, now + 30 * 60_000);
  assert.equal(emptySearches, 1);

  // 15 minutes later (other track AND with client.exclude): MUST stay cached with 0 extra searches.
  now += 15 * 60 * 1000;
  const r2 = resolver.resolve({ item: trackItemFor(album, 2), client: { exclude: ["nzb:old"] } });
  assert.equal(r2.sources.length, 0);
  assert.equal(emptySearches, 1, "negative cache must not re-search within 30m even with exclude");

  // 31 minutes later: negative cache expired -> allowed to re-search once.
  now += 16 * 60 * 1000;
  resolver.resolve({ item: trackItemFor(album, 1) });
  assert.equal(emptySearches, 2);

  // Unmatched case (indexer answered cleanly with non-matching results) -> 60m negative cache.
  let unmatchedSearches = 0;
  const kvMap2 = new Map<string, string>();
  let now2 = 1_760_000_000_000;
  const env2: HostEnv = {
    ...env,
    now: () => now2,
    kv: {
      get: (k) => kvMap2.get(k) ?? null,
      put: (k, v) => { kvMap2.set(k, v); },
      delete: (k) => { kvMap2.delete(k); },
      list: (p = "") => Array.from(kvMap2.keys()).filter((k) => k.startsWith(p)),
    },
    sources: {
      resolve: (q) => {
        if (q.kind === "indexer_search") {
          unmatchedSearches++;
          return {
            indexers: [{ status: "answered" }],
            candidates: [
              { title: "Daft Punk - Greatest Hits (2010) [FLAC]", nzbUrl: "https://althub.test/gh.nzb", indexer: "altHUB", size: 200_000_000 },
            ],
          };
        }
        return { candidates: [] };
      },
    },
  };
  const cache2 = new KVCache(env2);
  cache2.set("album_v2:al-302127", album, 24 * 60 * 60 * 1000);
  const resolver2 = new AlbumResolver(
    env2,
    cache2,
    new MusicCatalog(env2, cache2, new DeezerClient(env2, cache2), new MusicBrainzClient(env2, cache2), settings),
    settings
  );
  const u1 = resolver2.resolve({ item: trackItemFor(album, 0) });
  assert.equal(u1.sources.length, 0);
  assert.equal(cache2.get<CachedAlbumResolution>(albumCacheKey(album.id))?.expiresAt, now2 + 60 * 60_000);
  const initialCount = unmatchedSearches;
  now2 += 45 * 60 * 1000;
  resolver2.resolve({ item: trackItemFor(album, 1) });
  assert.equal(unmatchedSearches, initialCount, "unmatched negative cache must hold for 60 minutes");
});

test("0.2.6: never repeats the same (album, query) within the short dedup window (failover, concurrent in-flight, and timed-out retries)", () => {
  const album = sampleDiscoveryAlbum();
  const nzb1: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC] ReleaseA",
    nzbUrl: "https://althub.test/a.nzb",
    indexer: "altHUB",
    size: 130_000_000,
  };
  const nzb2: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC] ReleaseB",
    nzbUrl: "https://althub.test/b.nzb",
    indexer: "altHUB",
    size: 132_000_000,
  };

  let now = 1_760_000_000_000;
  let searchCount = 0;
  const kvMap = new Map<string, string>();
  const env: HostEnv = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k) => kvMap.get(k) ?? null,
      put: (k, v) => { kvMap.set(k, v); },
      delete: (k) => { kvMap.delete(k); },
      list: (p = "") => Array.from(kvMap.keys()).filter((k) => k.startsWith(p)),
    },
    http: { fetch: () => ({ status: 404, body: "" }) },
    settings: { get: () => ({}) },
    sources: {
      resolve: (q) => {
        if (q.kind === "indexer_search") {
          searchCount++;
          return { candidates: [nzb1, nzb2] };
        }
        if (q.kind === "release_files") {
          return {
            candidates: [
              {
                ...q.candidate!,
                files: album.tracks.map((t, i) => ({
                  index: i,
                  path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`,
                  size: 30_000_000,
                })),
              },
            ],
          };
        }
        return { candidates: [] };
      },
    },
  };
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 24 * 60 * 60 * 1000);
  const resolver = new AlbumResolver(
    env,
    cache,
    new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings),
    settings
  );

  // 1. Initial resolve searches once; failover (exclude nzb1) reuses the search memo with ZERO new searches!
  const first = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(first.sources.length, 1);
  assert.equal(searchCount, 1);

  now += 20_000;
  const failover = resolver.resolve({ item: trackItemFor(album, 0), client: { exclude: [first.sources[0].id] } });
  assert.equal(failover.sources.length, 1);
  assert.notEqual(failover.sources[0].id, first.sources[0].id);
  assert.equal(searchCount, 1, "failover within 5m must reuse cached query candidates without re-searching indexer");

  // 2. Concurrent worker guard: if another worker started the same (album, query) <6s ago,
  //    yield pending without firing a parallel search or caching a premature negative result.
  const kvInflight = new Map<string, string>();
  let nowInfl = 1_760_000_000_000;
  let inflSearches = 0;
  const envInfl: HostEnv = {
    ...env,
    now: () => nowInfl,
    kv: {
      get: (k) => kvInflight.get(k) ?? null,
      put: (k, v) => { kvInflight.set(k, v); },
      delete: (k) => { kvInflight.delete(k); },
      list: (p = "") => Array.from(kvInflight.keys()).filter((k) => k.startsWith(p)),
    },
    sources: {
      resolve: (q) => {
        if (q.kind === "indexer_search") {
          inflSearches++;
          return { candidates: [nzb1] };
        }
        return { candidates: [] };
      },
    },
  };
  const cacheInfl = new KVCache(envInfl);
  cacheInfl.set("album_v2:al-302127", album, 24 * 60 * 60 * 1000);
  // Simulate Worker 1 having written inflight 500ms ago (still running).
  cacheInfl.set(
    searchMemoKey(album.id, "Daft Punk Discovery"),
    { status: "inflight", at: nowInfl - 500, rawCount: 0 },
    5 * 60 * 1000
  );
  const resolverInfl = new AlbumResolver(
    envInfl,
    cacheInfl,
    new MusicCatalog(envInfl, cacheInfl, new DeezerClient(envInfl, cacheInfl), new MusicBrainzClient(envInfl, cacheInfl), settings),
    settings
  );

  const concurrent = resolverInfl.resolve({ item: trackItemFor(album, 1) });
  assert.equal(concurrent.pending, true, "concurrent worker must yield pending while primary search is in-flight");
  assert.equal(inflSearches, 0, "concurrent worker must NOT launch parallel duplicate search");
  assert.equal(cacheInfl.get(albumCacheKey(album.id)), null, "must not write negative cache while primary search is in-flight");

  // 3. If Worker 1 timed out / died (>6s ago without updating memo), its attempt said nothing
  //    about the album (W348): the next call searches again, exactly once. (Whatever that fresh,
  //    complete search finds decides the album; pending indexers are covered by the W348 test.)
  nowInfl += 10_000;
  resolverInfl.resolve({ item: trackItemFor(album, 1) });
  assert.equal(inflSearches, 2, "the expired primary is retried once and failed file checks allow the year variant");
  resolverInfl.resolve({ item: trackItemFor(album, 1) });
  assert.equal(inflSearches, 2, "neither query is repeated during the fallback");
});

/** Time left on Ether's same-press re-ask (it waits at most 3 s). */
const SHORT_CALL_MS = 3000;

/** An album resolved from `copies` NZB candidates, ready for host_refused requests. */
function hostRefusedRig(copies: number, unrelatedAlternative = false) {
  const album = sampleDiscoveryAlbum();
  const candidates: SourceCandidate[] = Array.from({ length: copies }, (_, i) => ({
    title: unrelatedAlternative && i > 0
      ? "Unrelated Artist - Unrelated Album FLAC"
      : `Daft Punk - Discovery (2001) [FLAC] Release${i}`,
    nzbUrl: `https://althub.test/${i}.nzb`,
    indexer: "altHUB",
    size: 130_000_000 + i,
  }));
  const { env, kvMap, calls } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates };
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...q.candidate!,
              files: album.tracks.map((t, i) => ({
                index: i,
                path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`,
                size: 30_000_000,
              })),
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 24 * 60 * 60 * 1000);
  const resolver = new AlbumResolver(
    env,
    cache,
    new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings),
    settings
  );
  const item = trackItemFor(album, 0);
  const first = resolver.resolve({ item });
  assert.ok(first.sources.length > 0);
  calls.length = 0;
  return { album, item, resolver, cache, kvMap, calls, first, env };
}

test("host_refused: a copy Ether refused is not served again and another copy of the record answers without a search", () => {
  const { album, item, resolver, cache, calls, first } = hostRefusedRig(1);
  const refused = first.sources[0].id;
  // The record holds a second verified copy (a resolve that verified two releases).
  const record = cache.get<any>(albumCacheKey(album.id));
  const second = { ...record.releases[0], releaseId: "nzb:https://althub.test/second.nzb" };
  cache.set(albumCacheKey(album.id), { ...record, releases: [...record.releases, second] }, 60_000);
  const res = resolver.resolve({ item, client: { exclude: [refused], host_refused: [refused] } });
  assert.equal(res.pending, undefined);
  assert.deepEqual(res.sources.map((s) => s.id), [second.releaseId]);
  assert.equal(calls.length, 0, "no host call: the other copy was already known");
});

test("host_refused: an unprobed candidate of the remembered search is still offered, without a new search", () => {
  const { item, resolver, calls, first } = hostRefusedRig(2);
  const refused = first.sources[0].id;
  const res = resolver.resolve({ item, client: { exclude: [refused], host_refused: [refused] } });
  assert.equal(res.sources.length, 1);
  assert.notEqual(res.sources[0].id, refused);
  assert.ok(!calls.some((c) => c.kind === "indexer_search"), "the search memo is reused");
});

test("host_refused: an unrelated search hit does not invalidate the album on retry", () => {
  const { album, item, resolver, cache, calls, first } = hostRefusedRig(2, true);
  const refused = first.sources[0].id;
  const record = cache.get(albumCacheKey(album.id));
  const response = resolver.resolve({ item, client: { exclude: [refused], host_refused: [refused] } }, SHORT_CALL_MS);
  assert.deepEqual(response, { sources: [], ttlSec: 30 });
  assert.deepEqual(cache.get(albumCacheKey(album.id)), record);
  assert.deepEqual(calls, []);
});

test("host_refused: with no other candidate remembered the answer is empty and nothing is searched", () => {
  const { album, item, resolver, cache, kvMap, calls, first } = hostRefusedRig(2);
  const refused = first.sources[0].id;
  for (const key of Array.from(kvMap.keys())) if (key.startsWith("sq_v2:")) kvMap.delete(key);
  const record = cache.get(albumCacheKey(album.id));
  const res = resolver.resolve({ item, client: { exclude: [refused], host_refused: [refused] } }, SHORT_CALL_MS);
  assert.deepEqual(res.sources, []);
  assert.equal(res.pending, undefined);
  assert.equal(calls.length, 0);
  assert.deepEqual(cache.get(albumCacheKey(album.id)), record);
});

test("host_refused: a copy served from the recording memo for an album record without the track is refused without wiping the album record", () => {
  const { album, item, resolver, cache, calls, first } = hostRefusedRig(1);
  const recItem = { ...item, hints: { ...(item.hints || {}), isrc: "GBDUW0000053" } };
  const record = cache.get<any>(albumCacheKey(album.id));
  const refused = first.sources[0].id;
  cache.set(albumCacheKey("rec-GBDUW0000053"), { ...record, albumId: "rec-GBDUW0000053" }, 60_000);
  // The album's own record has releases, but none that carries this track.
  const partial = { ...record, releases: record.releases.map((r: any) => ({ ...r, tracks: {} })) };
  cache.set(albumCacheKey(album.id), partial, 60_000);
  const res = resolver.resolve({ item: recItem, client: { exclude: [refused], host_refused: [refused] } }, SHORT_CALL_MS);
  assert.deepEqual(res.sources, []);
  assert.equal(res.ttlSec, 30);
  assert.equal(calls.length, 0);
  assert.deepEqual(cache.get(albumCacheKey(album.id)), partial, "album record kept");
});

test("host_refused: a press with time to spare, or no stated deadline, re-resolves as before and never returns the refused copy", () => {
  for (const budget of [12_000, 3501, undefined]) {
    const { album, item, resolver, cache, first } = hostRefusedRig(1);
    const refused = first.sources[0].id;
    const record = cache.get(albumCacheKey(album.id));
    const res = resolver.resolve({ item, client: { exclude: [refused], host_refused: [refused] } }, budget);
    assert.ok(!res.sources.some((s) => s.id === refused), `budget ${budget}`);
    assert.notDeepEqual(cache.get(albumCacheKey(album.id)), record, `budget ${budget}: the usual re-resolve ran`);
  }
});

test("host_refused: a copy the recording memo holds is answered at any budget", () => {
  const { album, item, resolver, cache, calls, first } = hostRefusedRig(1);
  const recItem = { ...item, hints: { ...(item.hints || {}), isrc: "GBDUW0000053" } };
  const refused = first.sources[0].id;
  const record = cache.get<any>(albumCacheKey(album.id));
  const other = { ...record.releases[0], releaseId: "nzb:https://althub.test/other.nzb" };
  cache.set(albumCacheKey("rec-GBDUW0000053"), { ...record, albumId: "rec-GBDUW0000053", releases: [other] }, 60_000);
  const res = resolver.resolve({ item: recItem, client: { exclude: [refused], host_refused: [refused] } }, 12_000);
  assert.deepEqual(res.sources.map((s) => s.id), [other.releaseId]);
  assert.equal(calls.length, 0);
});

test("X-Ether-Deadline is read as the time left on the call", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  assert.equal(deadlineBudgetMs({ "X-Ether-Deadline": "2026-12-05T12:00:03Z" }, now), 3000);
  assert.equal(deadlineBudgetMs({ "x-ether-deadline": "2026-12-05T12:00:03Z" }, now), 3000);
  assert.equal(deadlineBudgetMs({ "X-Ether-Deadline": "2026-12-05T11:59:00Z" }, now), 0);
  assert.equal(deadlineBudgetMs({ "X-Ether-Deadline": "soon" }, now), undefined);
  assert.equal(deadlineBudgetMs({}, now), undefined);
  assert.equal(deadlineBudgetMs(undefined, now), undefined);
});

test("host_refused: the resolve route passes the X-Ether-Deadline header to the resolver", () => {
  const { env, item, cache, album, first } = hostRefusedRig(1);
  const refused = first.sources[0].id;
  const handle = createHandler(env);
  const call = (secondsLeft: number | undefined) =>
    handle({
      method: "POST",
      path: "/ether/v1/kinds/music/resolve",
      headers: secondsLeft === undefined ? {} : { "X-Ether-Deadline": new Date(env.now() + secondsLeft * 1000).toISOString() },
      body: { item, client: { exclude: [refused], host_refused: [refused] } },
    }).body as { sources: unknown[]; ttlSec?: number };
  const record = new KVCache(env).get(albumCacheKey(album.id), { fresh: true });
  assert.ok(record);
  const quick = call(3);
  assert.deepEqual(quick.sources, []);
  assert.equal(quick.ttlSec, 30);
  assert.deepEqual(new KVCache(env).get(albumCacheKey(album.id), { fresh: true }), record, "record kept on the short call");
  call(12);
  assert.notDeepEqual(new KVCache(env).get(albumCacheKey(album.id), { fresh: true }), record, "a call with time to spare re-resolves");
});

test("host_refused: when every known copy was refused the record is kept and the answer is empty at once", () => {
  const { album, item, resolver, cache, calls, first } = hostRefusedRig(1);
  assert.equal(first.sources.length, 1);
  const refused = first.sources[0].id;
  const record = cache.get(albumCacheKey(album.id));
  assert.ok(record);
  const req = { item, client: { exclude: [refused], host_refused: [refused] } };
  for (let i = 0; i < 3; i++) {
    const res = resolver.resolve(req, SHORT_CALL_MS);
    assert.equal(res.pending, undefined, "Ether's re-ask cannot poll");
    assert.deepEqual(res.sources, []);
    assert.equal(res.ttlSec, 30);
  }
  assert.equal(calls.length, 0, "no search, listing or check on a refused copy");
  assert.deepEqual(cache.get(albumCacheKey(album.id)), record, "album record kept untouched");
  // Without the refusal the same copy is still the answer (nothing was forgotten).
  assert.equal(resolver.resolve({ item }).sources[0].id, refused);
});

test("host_refused: an exclude without it (the listener asked for another version) still re-resolves", () => {
  const { album, item, resolver, cache, first } = hostRefusedRig(1);
  const own = first.sources[0].id;
  const record = cache.get(albumCacheKey(album.id));
  const res = resolver.resolve({ item, client: { exclude: [own] } });
  assert.deepEqual(res.sources, []);
  assert.notDeepEqual(cache.get(albumCacheKey(album.id)), record, "the record was dropped and resolved again");
});

test("host_refused: the listener's own exclusions emptying the record keep the usual re-resolve", () => {
  const { album, item, resolver, cache, first } = hostRefusedRig(1);
  const own = first.sources[0].id;
  const record = cache.get(albumCacheKey(album.id));
  // Ether refused some other copy; the only copy of this track is excluded by the listener.
  const res = resolver.resolve({ item, client: { exclude: [own, "nzb:https://elsewhere.test/x.nzb"], host_refused: ["nzb:https://elsewhere.test/x.nzb"] } }, SHORT_CALL_MS);
  assert.deepEqual(res.sources, []);
  assert.notDeepEqual(cache.get(albumCacheKey(album.id)), record, "the record was dropped and resolved again");
});

test("host_refused: a malformed value is ignored like an old host", () => {
  const { album, item, resolver, cache, first } = hostRefusedRig(1);
  const own = first.sources[0].id;
  const record = cache.get(albumCacheKey(album.id));
  const client = { exclude: [own], host_refused: own } as unknown as KindResolveRequest["client"];
  resolver.resolve({ item, client });
  assert.notDeepEqual(cache.get(albumCacheKey(album.id)), record);
});

test("host_refused: another copy of the same recording held in memory answers when the album's copy was refused", () => {
  const { album, item, resolver, cache, calls, first } = hostRefusedRig(1);
  const recItem = { ...item, hints: { ...(item.hints || {}), isrc: "GBDUW0000053" } };
  const refused = first.sources[0].id;
  const record = cache.get<any>(albumCacheKey(album.id));
  const other = { ...record.releases[0], releaseId: "nzb:https://althub.test/other.nzb" };
  cache.set(albumCacheKey("rec-GBDUW0000053"), { ...record, albumId: "rec-GBDUW0000053", releases: [other] }, 60_000);
  const res = resolver.resolve({ item: recItem, client: { exclude: [refused], host_refused: [refused] } }, SHORT_CALL_MS);
  assert.equal(res.sources.length, 1);
  assert.equal(res.sources[0].id, "nzb:https://althub.test/other.nzb");
  assert.equal(res.ttlSec, 3600);
  assert.equal(calls.length, 0);
  assert.deepEqual(cache.get(albumCacheKey(album.id)), record, "album record kept");
  // Both copies refused: empty, and the recording memo is kept too.
  const both = resolver.resolve({ item: recItem, client: { exclude: [refused, other.releaseId], host_refused: [refused, other.releaseId] } }, SHORT_CALL_MS);
  assert.deepEqual(both.sources, []);
  assert.equal(both.pending, undefined);
  assert.equal(calls.length, 0);
  assert.ok(cache.get(albumCacheKey("rec-GBDUW0000053")), "recording memo kept");
});

test("host_refused: a copy answered through a negative album record and then refused answers empty and keeps the memo", () => {
  const { album, item, resolver, cache, calls, first } = hostRefusedRig(1);
  const recItem = { ...item, hints: { ...(item.hints || {}), isrc: "GBDUW0000053" } };
  const record = cache.get<any>(albumCacheKey(album.id));
  const now = record.resolvedAt;
  cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: now, expiresAt: now + 60_000, releases: [], negative: true, completedSearch: true }, 60_000);
  cache.set(albumCacheKey("rec-GBDUW0000053"), { ...record, albumId: "rec-GBDUW0000053" }, 60_000);
  const refused = first.sources[0].id;
  const served = resolver.resolve({ item: recItem });
  assert.equal(served.sources[0]?.id, refused, "served from the recording memo");
  const res = resolver.resolve({ item: recItem, client: { exclude: [refused], host_refused: [refused] } }, SHORT_CALL_MS);
  assert.deepEqual(res.sources, []);
  assert.equal(res.pending, undefined);
  assert.equal(res.ttlSec, 30);
  assert.equal(calls.length, 0);
  assert.ok(cache.get(albumCacheKey("rec-GBDUW0000053")), "recording memo kept");
});

test("an indexer that cannot search audio does not keep an answered miss pending", () => {
  const answered = { indexerId: "audio", status: "answered", results: 0 };
  const unsupported = { indexerId: "video", status: "error", error: "category_unsupported" };

  assert.equal(searchIncomplete({ indexers: [answered, unsupported] }), false);
  assert.equal(searchIncomplete({ indexers: [unsupported] }), true);
  assert.equal(searchIncomplete({ indexers: [answered, unsupported, { status: "skipped" }] }), true);
  assert.equal(searchIncomplete({ indexers: [answered, unsupported, { status: "timed_out" }] }), true);
  assert.equal(searchIncomplete({ indexers: [answered, unsupported], pending: [{ indexerId: "slow" }] }), true);
});

test("W348: an album with pending indexers is retried after a short cooldown", () => {
  const album = sampleDiscoveryAlbum();
  const late: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "SlowIndexer",
    nzbUrl: "https://slow.test/discovery.nzb",
    size: 430_000_000,
  };
  let clock = 1_760_000_000_000;
  let searches = 0;
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        searches++;
        // First answers: nothing yet, one indexer still running; then it answers.
        return searches < 3
          ? { candidates: [], pending: [{ indexerId: "slow", indexer: "SlowIndexer" }], indexers: [{ indexerId: "slow", status: "pending" }] }
          : { candidates: [late], indexers: [{ indexerId: "slow", status: "answered", results: 1 }] };
      }
      if (q.kind === "release_files") {
        return { candidates: [{ ...q.candidate!, files: album.tracks.map((t, i) => ({ index: i, path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`, size: 30_000_000 })) }] };
      }
      if (q.kind === "usenet_check") return { candidates: [{ ...late, usenetCheck: { available: true, checked: 8, missing: 0 } }] };
      return { candidates: [] };
    },
  });
  env.now = () => clock;
  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 24 * 60 * 60 * 1000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings), settings);

  const first = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(first.pending, true, "an empty answer with indexers pending is not a verdict");
  assert.equal(cache.get(albumCacheKey(album.id)), null, "no negative album while indexers are pending");
  // Every track of the album asks meanwhile; none gets a cached empty answer.
  assert.equal(resolver.resolve({ item: trackItemFor(album, 3) }).pending, true);

  let res = first;
  for (let i = 0; res.pending && i < 10; i++) {
    clock += 31_000; // past the brief inconclusive album cooldown
    res = resolver.resolve({ item: trackItemFor(album, 0) });
  }
  assert.equal(res.pending, undefined);
  assert.equal(res.sources[0]?.release?.candidate?.nzbUrl, late.nzbUrl);
  assert.equal(searches, 3);
});

test("#781: a usenet_check that would not fit the 5 s /resolve deadline is deferred to the next slice without re-listing", () => {
  const album = sampleDiscoveryAlbum();
  const flac: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "NZBgeek",
    nzbUrl: "https://api.nzbgeek.info/api?t=get&id=slow-archive",
    size: 430_000_000,
  };
  let clock = 1_760_000_000_000;
  // Host timings from the issue: a quick search, a slow multi-volume listing, a slow check.
  const cost: Record<string, number> = { indexer_search: 300, release_files: 2000, usenet_check: 3000 };
  const { env, calls } = makeFakeHost({
    onResolve: (q) => {
      clock += cost[q.kind] || 0;
      if (q.kind === "indexer_search") return { candidates: [flac] };
      if (q.kind === "release_files") {
        return {
          candidates: [{
            ...q.candidate!,
            files: album.tracks.map((t, idx) => ({ index: idx, path: `${String(idx + 1).padStart(2, "0")} - ${t.title}.flac`, size: 30_000_000 })),
          }],
        };
      }
      if (q.kind === "usenet_check") {
        return { candidates: [{ ...flac, usenetCheck: { available: true, checked: 32, missing: 0, cached: false } }] };
      }
      return { candidates: [] };
    },
  });
  env.now = () => clock;
  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  let res: ReturnType<typeof resolver.resolve> = { sources: [], pending: true };
  let slices = 0;
  while (res.pending && slices < 8) {
    const before = clock;
    res = resolver.resolve({ item: trackItemFor(album, 0) });
    slices++;
    assert.ok(clock - before < 5000, `slice ${slices} took ${clock - before} ms`);
  }
  assert.equal(res.pending, undefined);
  assert.equal(res.sources[0]?.release?.candidate?.nzbUrl, flac.nzbUrl);
  assert.equal(calls.filter((q) => q.kind === "release_files").length, 1);
  assert.equal(calls.filter((q) => q.kind === "usenet_check").length, 1);
  assert.equal(slices, 2);
});

test("a matched multi-volume RAR whose matching eats the slice still gets its usenet_check", () => {
  const album = sampleDiscoveryAlbum();
  const rar: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "Example Indexer",
    nzbUrl: "https://indexer.example/api?t=get&id=big-rar",
    size: 430_000_000,
  };
  let clock = 1_760_000_000_000;
  const cost: Record<string, number> = { indexer_search: 300, release_files: 500, usenet_check: 1500 };
  const { env, calls } = makeFakeHost({
    onResolve: (q) => {
      clock += cost[q.kind] || 0;
      if (q.kind === "indexer_search") return { candidates: [rar] };
      if (q.kind === "release_files") {
        return {
          candidates: [{
            ...q.candidate!,
            files: [
              {
                index: 0,
                path: "discovery.part01.rar",
                size: 100_000_000,
                members: album.tracks.map((t, idx) => ({ index: idx, path: `${String(idx + 1).padStart(2, "0")} - ${t.title}.flac`, size: 30_000_000 })),
              },
              { index: 1, path: "discovery.part02.rar", size: 100_000_000 },
            ],
          }],
        };
      }
      if (q.kind === "usenet_check") {
        return { candidates: [{ ...rar, usenetCheck: { available: true, checked: 32, missing: 0, cached: false } }] };
      }
      return { candidates: [] };
    },
  });
  env.now = () => clock;
  // Matching a 39-track archive costs seconds in the plugin sandbox. The match is not timed by the fake host, so
  // its cost is charged where it is reported: each time the archive is logged as matched, 2.5 s of the slice are gone.
  env.log = (_level, msg) => {
    if (String(msg).includes("matched=true")) clock += 2500;
  };
  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  let res: ReturnType<typeof resolver.resolve> = { sources: [], pending: true };
  let slices = 0;
  while (res.pending && slices < 8) {
    res = resolver.resolve({ item: trackItemFor(album, 0) });
    slices++;
  }
  assert.equal(res.pending, undefined, `still pending after ${slices} slices`);
  assert.equal(res.sources[0]?.release?.candidate?.nzbUrl, rar.nzbUrl);
  assert.equal(calls.filter((q) => q.kind === "usenet_check").length, 1);
  assert.equal(calls.filter((q) => q.kind === "release_files").length, 1);
  assert.equal(slices, 2);
});

test("a song its album could not play is found on a single carrying the same recording (ISRC)", () => {
  const album = sampleDiscoveryAlbum();
  const single: SourceCandidate = {
    title: "Daft Punk - One More Time (2000) [FLAC]",
    indexer: "NZBgeek",
    nzbUrl: "https://api.nzbgeek.info/api?t=get&id=omt-single",
    size: 90_000_000,
  };
  let skipAlternate = true;
  const { env, calls } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        const alternate = /one more time/i.test(q.query || "");
        if (!alternate && skipAlternate) return { candidates: [], indexers: [{ status: "skipped", reason: "paused_backoff" }] };
        return { candidates: alternate ? [single] : [], indexers: [{ status: "answered" }] };
      }
      if (q.kind === "release_files") {
        return { candidates: [{ ...q.candidate!, files: [
          { index: 0, path: "01 - One More Time.flac", size: 40_000_000 },
          { index: 1, path: "02 - One More Time (Radio Edit).flac", size: 25_000_000 },
        ] }] };
      }
      if (q.kind === "usenet_check") return { candidates: [{ ...single, usenetCheck: { available: true, checked: 8, missing: 0 } }] };
      return { candidates: [] };
    },
  });
  env.http.fetch = (req) => req.url.includes("musicbrainz.org/ws/2/recording")
    ? { status: 200, body: JSON.stringify({ recordings: [{ "artist-credit": [{ name: "Daft Punk" }], releases: [
        { title: "Discovery", status: "Official", "track-count": 14, "release-group": { "primary-type": "Album" } },
        { title: "One More Time", status: "Official", "track-count": 2, "release-group": { "primary-type": "Single" } },
        { title: "Club Hits 2001", status: "Official", "track-count": 30, "release-group": { "primary-type": "Album", "secondary-types": ["Compilation"] } },
      ] }] }) }
    : { status: 404, body: "" };
  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);
  const item = trackItemFor(album, 0);
  item.hints = { ...(item.hints || {}), isrc: "GBDUW0000053" };

  assert.equal(resolver.resolve({ item }).pending, true);
  assert.equal(cache.get(albumCacheKey("rec-GBDUW0000053")), null);
  assert.equal(cache.get(albumCacheKey("rec-GBDUW0000053-0")), null);
  skipAlternate = false;
  let res = resolver.resolve({ item });
  for (let i = 0; res.pending && i < 12; i++) res = resolver.resolve({ item });
  assert.equal(res.pending, undefined);
  assert.equal(res.sources[0]?.release?.candidate?.nzbUrl, single.nzbUrl);
  assert.equal(res.sources[0]?.release?.fileHint, "01 - One More Time.flac");
  // The single was searched; the album itself and the compilation were not tried after it matched.
  assert.ok(calls.some((q) => q.kind === "indexer_search" && /one more time/i.test(q.query || "")));
  assert.ok(!calls.some((q) => q.kind === "indexer_search" && /club hits/i.test(q.query || "")));
  // Any album's copy of the same recording now plays from the remembered answer at once.
  const other = { ...item, id: "tr-999", parentId: "al-999", hints: { ...(item.hints || {}), albumId: "al-999", albumTitle: "Club Hits 2001" } };
  cache.set(albumCacheKey("al-999"), { albumId: "al-999", resolvedAt: env.now(), expiresAt: env.now() + 60_000, releases: [], negative: true, completedSearch: true }, 60_000);
  const again = resolver.resolve({ item: other });
  assert.equal(again.sources[0]?.release?.candidate?.nzbUrl, single.nzbUrl);
});

test("an inconclusive album reaches alternate recordings, stores its ISRC, and cools down album searches", () => {
  const album = sampleDiscoveryAlbum();
  const artist = album.artistName;
  const item = trackItemFor(album, 0);
  const isrc = "GBDUW0000053";
  const ep = { title: "Daft Punk - Around the World EP (2000) [FLAC]", nzbUrl: "https://indexer.test/ep.nzb" };
  for (const foundByDeezer of [true, false]) {
    const hosts = makeFakeHost({ onResolve: (q) => {
      if (q.kind === "indexer_search") {
        if (q.query?.includes("Discovery")) return { candidates: [], done: false };
        return { candidates: q.query?.includes("Around the World") ? [ep] : [], indexers: [{ status: "answered" }] };
      }
      if (q.kind === "release_files") return { candidates: [{ ...ep, files: [
        { index: 0, path: "01 - One More Time (Demo).flac", size: 30_000_000 },
        { index: 2, path: "03 - One More Time (2025 Remaster).flac", size: 30_000_000 },
      ] }] };
      return { candidates: [{ ...ep, usenetCheck: { available: true, checked: 8, missing: 0 } }] };
    } });
    let now = hosts.env.now();
    hosts.env.now = () => now;
    const lookups: string[] = [];
    hosts.env.http.fetch = ({ url }) => {
      lookups.push(url);
      const body = url.includes("api.deezer.com")
        ? { id: Number(item.hints?.deezerTrackId), ...(foundByDeezer ? { isrc } : {}) }
        : url.includes("isrc%3A")
          ? { recordings: [{ "artist-credit": [{ name: artist }], releases: [
            { title: "Around the World EP", status: "Official", "track-count": 2, "release-group": { "primary-type": "EP" } },
          ] }] }
          : { count: 2, recordings: [
            { title: "One More Time", length: album.tracks[0].durationSec * 1000, isrcs: [isrc],
              "artist-credit": [{ name: artist }], releases: [{ status: "Official", title: album.title }] },
            { title: "One More Time", disambiguation: "live", length: album.tracks[0].durationSec * 1000,
              isrcs: ["GBDUW0000054"], "artist-credit": [{ name: artist }],
              releases: [{ status: "Official", title: album.title }] },
          ] };
      return { status: 200, body: JSON.stringify(body) };
    };
    const resolver = resolverFor(album, () => ({ candidates: [] }), hosts);
    let response = resolver.resolve({ item });
    for (let i = 0; i < 10 && response.pending; i++) {
      now += response.retryInMs ?? 250;
      response = resolver.resolve({ item });
    }
    assert.equal(response.sources[0]?.release?.fileHint, "03 - One More Time (2025 Remaster).flac");
    const cache = new KVCache(hosts.env);
    assert.equal(cache.get(`track_isrc:${item.id}`), isrc);
    assert.equal(cache.get(albumCacheKey(album.id)), null);
    const albumQueries = hosts.calls.filter((q) => q.kind === "indexer_search" && q.query?.includes("Discovery"));
    assert.equal(new Set(albumQueries.map((q) => q.query)).size, albumQueries.length);
    assert.equal(lookups.filter((url) => url.includes("api.deezer.com")).length, 1);
    assert.equal(lookups.filter((url) => url.includes("recording%3A")).length, foundByDeezer ? 0 : 1);
  }
});

test("a failed name match allows the next query, and exact files rank above a verified superset", () => {
  const album = sampleDiscoveryAlbum();
  const releases = ["broken", "deluxe", "exact"].map((id) => ({
    title: `Daft Punk - Discovery (2001) [FLAC] ${id}`, nzbUrl: `https://indexer.test/${id}.nzb`,
  }));
  const host = makeFakeHost({ onResolve: (q) => {
    if (q.kind === "indexers") return { candidates: [], indexers: [{ kind: "newznab" }, { kind: "torznab" }] };
    if (q.kind === "indexer_search") return {
      candidates: q.query?.endsWith("2001") ? [releases[0], releases[2]] : releases.slice(0, 2),
      indexers: [{ status: "answered" }],
    };
    if (q.kind === "release_files") {
      const files = album.tracks.map((track, index) => ({ index, path: `0${index + 1} - ${track.title}.flac`, size: 30_000_000 }));
      if (q.candidate?.nzbUrl === releases[0].nzbUrl) files.pop();
      if (q.candidate?.nzbUrl === releases[1].nzbUrl) files.push({ index: 4, path: "05 - Bonus.flac", size: 30_000_000 });
      return { candidates: [{ ...q.candidate, files }] };
    }
    return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 8, missing: 0 } }] };
  } });
  const resolver = resolverFor(album, () => ({ candidates: [] }), host);
  const response = resolveUntilAnswered(resolver, trackItemFor(album, 0));
  assert.equal(response.sources[0]?.release?.candidate?.nzbUrl, releases[2].nzbUrl);
  assert.equal(response.sources[1]?.release?.candidate?.nzbUrl, releases[1].nzbUrl);
  assert.equal(host.calls.some((q) => q.stream), false, "mixed indexers retain the configured source ordering");
  assert.deepEqual(host.calls.filter((q) => q.kind === "release_files").map((q) => q.candidate?.nzbUrl),
    releases.map((release) => release.nzbUrl));
});

test("with the default release order and Usenet indexers, a slow indexer and listing cost one search and one NZB", () => {
  const album = { ...sampleDiscoveryAlbum(), artistName: "AC/DC" };
  const other = { title: "ACDC - Discovery (2001) [FLAC] copy", nzbUrl: "https://indexer.test/other.nzb" };
  const fast = { title: "ACDC - Discovery (2001) [FLAC] Deluxe", nzbUrl: "https://indexer.test/fast.nzb" };
  const host = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexers") return { candidates: [], indexers: [{ kind: "newznab" }] };
      if (q.kind === "indexer_search") {
        assert.equal(q.stream, true);
        return { done: false, searchId: "primary", candidates: [] };
      }
      if (q.kind === "indexer_search_results") return { done: false, searchId: "primary", candidates: [fast, other] };
      if (q.kind === "release_files") {
        assert.equal(q.detach, true);
        if (now < started + 1500) return { started: true };
        return { candidates: [{ ...fast, files: [
          ...album.tracks.map((tr, index) => ({ index, path: `0${index + 1} - ${tr.title}.flac`, size: 30_000_000 })),
          { index: 4, path: "05 - One More Time (Live).flac", size: 30_000_000 },
        ] }] };
      }
      return { candidates: [{ ...fast, usenetCheck: { available: true, checked: 8, missing: 0 } }] };
    },
  });
  const started = host.env.now();
  let now = started;
  host.env.now = () => now;
  const cache = new KVCache(host.env);
  cache.set(`album_v2:${album.id}`, album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const makeResolver = () => new AlbumResolver(host.env, cache,
    new MusicCatalog(host.env, cache, new DeezerClient(host.env, cache), new MusicBrainzClient(host.env, cache), settings), settings);
  const item = trackItemFor(album, 0);
  let result = makeResolver().resolve({ item });
  for (let i = 0; i < 12 && result.pending; i++) {
    now += result.retryInMs ?? 250;
    result = makeResolver().resolve({ item });
  }
  assert.equal(result.sources[0]?.release?.candidate?.nzbUrl, fast.nzbUrl);
  assert.equal(result.sources[0]?.release?.fileHint, "01 - One More Time.flac");
  assert.equal(now - started, 1500);
  assert.deepEqual(host.calls.filter((q) => q.kind === "indexer_search").map((q) => q.query), ["AC DC Discovery"]);
  assert.deepEqual([...new Set(host.calls.filter((q) => q.kind === "release_files").map((q) => q.candidate?.nzbUrl))], [fast.nzbUrl]);
  assert.deepEqual(host.calls.filter((q) => q.kind === "indexer_search_cancel").map((q) => q.searchId), ["primary"]);
  assert(host.calls.findIndex((q) => q.kind === "indexer_search_cancel") >
    host.calls.findIndex((q) => q.kind === "usenet_check"), "pending search stays live until a verified copy is ready");
  const before = host.calls.length;
  assert.equal(makeResolver().resolve({ item: trackItemFor(album, 1) }).sources[0]?.release?.fileHint, "02 - Aerodynamic.flac");
  assert.equal(host.calls.length, before, "a second press and sibling tracks use the verified warm mapping");
});

test("Usenet fetches another release only after the first one is found dead", () => {
  const album = { ...sampleDiscoveryAlbum(), title: "Discovery: Deluxe" };
  const releases = ["slow", "fast"].map((id) => ({
    title: `Daft Punk - Discovery (2001) [FLAC] ${id}`, nzbUrl: `https://indexer.test/${id}.nzb`,
  }));
  const order: string[] = [];
  let slowChecks = 0;
  const host = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { done: true, candidates: releases, indexers: [{ status: "answered" }] };
      const which = q.candidate?.nzbUrl === releases[0].nzbUrl ? "slow" : "fast";
      order.push(`${q.kind}/${which}`);
      if (q.kind === "release_files") return { candidates: [{ ...q.candidate, files:
        album.tracks.map((tr, index) => ({ index, path: `0${index + 1} - ${tr.title}.flac`, size: 30_000_000 })),
      }] };
      if (q.kind === "usenet_check") {
        assert.equal(q.timeoutMs, 250);
        if (which === "slow" && ++slowChecks < 3) return { started: true };
        return { candidates: [
          { ...q.candidate, usenetCheck: { available: which === "fast", missing: which === "fast" ? 0 : 8, checked: 8 } },
        ] };
      }
      return { candidates: [] };
    },
  });
  let now = host.env.now();
  host.env.now = () => now;
  const cache = new KVCache(host.env);
  cache.set(`album_v2:${album.id}`, album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
    releaseSources: ["usenet"] as const,
  };
  const resolver = new AlbumResolver(host.env, cache,
    new MusicCatalog(host.env, cache, new DeezerClient(host.env, cache), new MusicBrainzClient(host.env, cache), settings), settings);
  let result = resolver.resolve({ item: trackItemFor(album, 0) });
  for (let i = 0; i < 10 && result.pending; i++) {
    now += 1_000;
    result = resolver.resolve({ item: trackItemFor(album, 0) });
  }
  assert.equal(result.sources[0]?.release?.candidate?.nzbUrl, releases[1].nzbUrl);
  assert.deepEqual(order, ["release_files/slow", "usenet_check/slow", "usenet_check/slow", "usenet_check/slow", "release_files/fast", "usenet_check/fast"]);
  assert.equal(host.calls.filter((q) => q.kind === "indexer_search").length, 1);
});

function streamedAlbum(album: CanonicalAlbum, answer: HostEnv["sources"]["resolve"]) {
  const host = makeFakeHost({ onResolve(q) {
    if (q.kind === "indexers") return { indexers: [{ kind: "newznab" }] };
    if (q.kind === "usenet_check") return { candidates: [{ ...q.candidate, usenetCheck: { available: true, checked: 8, missing: 0 } }] };
    if (q.kind !== "release_files") return answer(q);
    const url = q.candidate?.nzbUrl;
    if (url?.includes("bad")) return { candidates: [] };
    const tracks = url?.includes("partial") ? album.tracks.slice(0, 10) : album.tracks;
    return { candidates: [{ ...q.candidate, files: tracks.map((t, index) => ({
      index, path: `CD${t.disc}/${String(t.trackNumber).padStart(2, "0")} - ${t.title}.flac`, size: 25_000_000,
    })) }] };
  } });
  return { ...host, play: (index: number) => resolverFor(album, () => ({ candidates: [] }), host).resolve({ item: trackItemFor(album, index) }) };
}

test("play milestones report the last search response and the source choice once", () => {
  const host = streamedAlbum(sampleDiscoveryAlbum(), () => ({ done: true, searchId: "ended",
    candidates: [{ title: "Daft Punk Discovery FLAC", nzbUrl: "https://test/full" }] }));
  const lines: string[] = [];
  host.env.log = (_, message) => { if (typeof message === "string" && message.startsWith("music-play ")) lines.push(message); };
  let now = host.env.now();
  host.env.now = () => now;
  const resolve = host.env.sources.resolve;
  host.env.sources.resolve = q => {
    if (q.kind === "release_files") now += 200;
    return resolve(q);
  };
  assert.ok(host.play(0).sources.length);
  assert.equal(lines.length, 1);
  assert.ok(lines[0].endsWith(`searchEndMs=${now - 200} choiceEndMs=${now}`), lines[0]);
  assert.deepEqual(host.calls.filter(q => q.kind === "indexer_search_cancel").map(q => q.searchId), ["ended"]);
});

test("streamed partial edition waits for the complete bonus disc", () => {
  const album = anniversaryAlbum();
  const title = "Amy Winehouse - Back To Black (2006) [FLAC]";
  const host = streamedAlbum(album, q => q.kind === "indexer_search"
    ? { done: false, searchId: "live", candidates: [{ title, size: 300000000, nzbUrl: "https://test/partial" }] }
    : { done: true, candidates: [...Array.from({ length: 24 }, (_, i) => ({ title: "Wrong Artist - Other Album " + i, nzbUrl: "https://test/reject" + i })), ...Array.from({ length: 27 }, (_, i) =>
      ({ title, size: 300000000, nzbUrl: "https://test/partial" + i })), { title, size: 600000000, nzbUrl: "https://test/full" }] });
  assert.equal(host.play(15).pending, true);
  assert.equal(host.kvMap.has(albumCacheKey(album.id)), false);
  assert.equal(host.play(15).sources[0]?.release?.candidate?.nzbUrl, "https://test/full");
});

test("streamed partial edition alone has only a short cache lifetime", () => {
  const album = anniversaryAlbum();
  const host = streamedAlbum(album, () => ({ done: true, candidates: [
    { title: "Amy Winehouse - Back To Black (2006) [FLAC]", nzbUrl: "https://test/partial" },
  ] }));
  let result = host.play(0);
  for (let i = 0; i < 5 && result.pending; i++) result = host.play(0);
  assert.ok(result.sources.length);
  const entry = new KVCache(host.env).get<CachedAlbumResolution>(albumCacheKey(album.id));
  assert.equal(entry?.releases[0]?.partial, true);
  assert.equal(entry?.expiresAt, host.env.now() + 30_000);
});

test("partial cache from a mixed search or an older install allows a new edition", () => {
  const album = anniversaryAlbum();
  let full = false;
  const host = streamedAlbum(album, () => ({ indexers: [{ status: "answered" }], candidates: [{
    title: "Amy Winehouse - Back To Black (2006) [FLAC]", nzbUrl: full ? "https://test/full" : "https://test/partial",
  }] }));
  const resolve = host.env.sources.resolve;
  host.env.sources.resolve = q => q.kind === "indexers" ? { indexers: [] } : resolve(q);
  let result = host.play(0);
  for (let i = 0; i < 6 && result.pending; i++) result = host.play(0);
  const cache = new KVCache(host.env);
  const entry = cache.get<CachedAlbumResolution>(albumCacheKey(album.id))!;
  assert.equal(entry.releases[0].partial, true);
  assert.equal(entry.expiresAt - entry.resolvedAt, 30000);
  cache.set(albumCacheKey(album.id), { ...entry, expiresAt: entry.resolvedAt + 86400000 }, 86400000);
  const bonus = { ...trackItemFor(album, 15), recording: "isrc:XXAAA2600001" };
  const missing = resolverFor(album, () => ({ candidates: [] }), host).resolve({ item: bonus });
  assert.equal(missing.ttlSec, 30);
  full = true;
  host.env.now = () => entry.resolvedAt + 31000;
  result = host.play(15);
  for (let i = 0; i < 6 && result.pending; i++) result = host.play(15);
  assert.equal(result.sources[0]?.release?.candidate?.nzbUrl, "https://test/full");
});

test("mixed memo keeps another size and same-title torrents behind reposts", () => {
  const album = sampleDiscoveryAlbum();
  const title = "Daft Punk Discovery FLAC";
  const small = Array.from({ length: 25 }, (_, i) => ({ title, size: 300000000, nzbUrl: "https://test/" + i }));
  const rejects = Array.from({ length: 24 }, (_, i) => ({ title: "Wrong Artist - Other Album " + i, nzbUrl: "https://test/reject" + i }));
  const large = { title, size: 600000000, nzbUrl: "https://test/full" };
  const torrent = { title, size: 300000000, infoHash: "d".repeat(40) };
  const host = streamedAlbum(album, q => q.kind === "indexer_search"
    ? { candidates: [...small, large, torrent, ...rejects], indexers: [{ status: "answered" }] } : { candidates: [] });
  const resolve = host.env.sources.resolve;
  let retry = false;
  host.env.sources.resolve = q => q.kind === "indexers" ? { indexers: [] }
    : retry && q.kind === "release_files" && q.candidate?.size === 300000000 ? { candidates: [] } : resolve(q);
  assert.ok(host.play(0).sources.length);
  const cache = new KVCache(host.env);
  const memo = cache.get<{ candidates: SourceCandidate[] }>(searchMemoKey(album.id, "Daft Punk Discovery"));
  assert.ok(memo);
  assert.ok(memo.candidates.some(c => c.nzbUrl === large.nzbUrl));
  assert.ok(!memo.candidates.some(c => c.nzbUrl?.includes("reject")));
  cache.delete(albumCacheKey(album.id));
  retry = true;
  host.calls.length = 0;
  let result = host.play(1);
  for (let i = 0; i < 6 && result.pending; i++) result = host.play(1);
  assert.equal(result.sources[0]?.release?.candidate?.nzbUrl, large.nzbUrl);
  assert.ok(!host.calls.some(q => q.kind === "indexer_search"));
  assert.ok(host.calls.some(q => q.kind === "debrid_check" && q.infoHashes?.includes(torrent.infoHash)));
});

test("the next spelling is asked only after the first answered with nothing", () => {
  let now = 0;
  const asked: Array<[string, number]> = [];
  const host = streamedAlbum({ ...sampleDiscoveryAlbum(), artistName: "AC/DC" }, q => {
    if (q.kind === "indexer_search") asked.push([q.query!, now - started]);
    if (q.query === "ACDC Discovery") return { done: true, indexers: [{ status: "answered" }],
      candidates: [{ title: "ACDC Discovery FLAC", nzbUrl: "https://test/full" }] };
    if (q.kind === "indexer_search" || now - started < 750) return { done: false, searchId: "live", candidates: [] };
    return { done: true, candidates: [], indexers: [{ status: "answered" }] };
  });
  const started = now = host.env.now();
  host.env.now = () => now;
  let result = host.play(0);
  for (let i = 0; i < 8 && result.pending; i++) {
    now += 250;
    result = host.play(0);
  }
  assert.equal(result.sources[0]?.release?.candidate?.nzbUrl, "https://test/full");
  assert.deepEqual(asked, [["AC DC Discovery", 0], ["ACDC Discovery", 750]]);
});

// Listings answer at the given time after the first Play; releases are ranked in order.
function timedListings(readyAt: number[], good: number) {
  const album = sampleDiscoveryAlbum();
  let now = 0;
  const listed = new Map<string, number>();
  const host = makeFakeHost({ onResolve(q) {
    if (q.kind === "indexers") return { indexers: [{ kind: "newznab" }] };
    if (q.kind === "indexer_search") return { done: true, indexers: [{ status: "answered" }], candidates: readyAt.map((_, i) =>
      ({ title: "Daft Punk - Discovery (2001) [FLAC] " + i, size: 400000000 - i * 1000000, nzbUrl: "https://test/" + i })) };
    if (q.kind === "usenet_check") return { candidates: [{ ...q.candidate, usenetCheck: { available: true, checked: 8, missing: 0 } }] };
    if (q.kind !== "release_files") return { candidates: [] };
    const i = Number(q.candidate!.nzbUrl!.split("/").pop());
    if (!listed.has(String(i))) listed.set(String(i), now - started);
    if (now - started < readyAt[i]) return { started: true };
    return { candidates: [{ ...q.candidate, files: i !== good ? [] : album.tracks.map((t, index) =>
      ({ index, path: `0${index + 1} - ${t.title}.flac`, size: 30_000_000 })) }] };
  } });
  const started = now = host.env.now();
  host.env.now = () => now;
  const play = () => {
    const press = () => resolverFor(album, () => ({ candidates: [] }), host).resolve({ item: trackItemFor(album, 0) });
    let result = press();
    for (let i = 0; i < 80 && result.pending; i++) {
      now += 250;
      result = press();
    }
    return result;
  };
  return { play, listed };
}

test("after a bad first release the next two are listed side by side and no more", () => {
  const { play, listed } = timedListings([1000, 2000, 2000, 2000, 2000], 2);
  assert.equal(play().sources[0]?.release?.candidate?.nzbUrl, "https://test/2");
  assert.deepEqual([...listed], [["0", 0], ["1", 1250], ["2", 1250]]);
});

test("an overdue first listing gets exactly one release beside it", () => {
  const { play, listed } = timedListings([30000, 8000, 1000, 1000], 1);
  assert.equal(play().sources[0]?.release?.candidate?.nzbUrl, "https://test/1");
  assert.deepEqual([...listed], [["0", 0], ["1", 5000]]);
});

test("streamed reposts across polls leave space for another release", () => {
  const title = "Daft Punk - Discovery (2001) [FLAC]";
  const copies = Array.from({ length: 5 }, (_, i) => ({ title, nzbUrl: "https://test/bad" + i, size: 400000000 + i }));
  const host = streamedAlbum(sampleDiscoveryAlbum(), q => q.kind === "indexer_search"
    ? { done: false, searchId: "live", candidates: copies.slice(0, 3) }
    : { done: true, candidates: [...copies.slice(3), { title: title + " Deluxe", nzbUrl: "https://test/full" }] });
  host.play(0);
  assert.equal(host.play(0).sources[0]?.release?.candidate?.nzbUrl, "https://test/full");
  assert.equal(host.calls.filter(q => q.kind === "release_files").length, 2);
});

test("streamed skipped answers allow a fresh Play", () => {
  let skipped = true;
  const host = streamedAlbum(sampleDiscoveryAlbum(), () => skipped
    ? { candidates: [], indexers: [{ status: "answered" }, { status: "skipped" }] }
    : { candidates: [{ title: "Daft Punk Discovery FLAC", nzbUrl: "https://test/full" }] });
  host.play(0);
  skipped = false;
  assert.equal(host.play(1).sources[0]?.release?.candidate?.nzbUrl, "https://test/full");
});

test("streamed Usenet answers do not replace mixed source search results", () => {
  const album = sampleDiscoveryAlbum();
  const torrent = { infoHash: "a".repeat(40), title: "Daft Punk Discovery FLAC" };
  const answer = () => ({ candidates: [torrent], indexers: [{ status: "answered" }] });
  const host = makeFakeHost({ onResolve: answer });
  resolverFor(album, answer, host, ["usenet"]).resolve({ item: trackItemFor(album, 0) });
  assert.equal(host.kvMap.has(searchMemoKey(album.id, "Daft Punk Discovery")), false);
  host.calls.length = 0;
  resolverFor(album, answer, host).resolve({ item: trackItemFor(album, 1) });
  assert.ok(host.calls.some(q => q.kind === "indexer_search" && q.query === "Daft Punk Discovery"));
  assert.ok(host.calls.some(q => q.kind === "debrid_check" && q.infoHashes?.includes(torrent.infoHash)));
});

test("reaching the Usenet listing cap while an indexer is still answering leaves the album inconclusive", () => {
  const album = sampleDiscoveryAlbum();
  const candidates = Array.from({ length: 5 }, (_, index) => ({
    title: `Daft Punk - Discovery (2001) [FLAC] copy ${index}`,
    nzbUrl: `https://indexer.test/copy-${index}.nzb`,
  }));
  const host = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search" || q.kind === "indexer_search_results") {
        return { done: false, searchId: "pending", candidates };
      }
      return { candidates: [] };
    },
  });
  const cache = new KVCache(host.env);
  cache.set(`album_v2:${album.id}`, album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
    releaseSources: ["usenet"] as const,
  };
  const resolver = new AlbumResolver(host.env, cache,
    new MusicCatalog(host.env, cache, new DeezerClient(host.env, cache), new MusicBrainzClient(host.env, cache), settings), settings);
  const item = trackItemFor(album, 0);
  assert.equal(resolver.resolve({ item }).pending, true);
  for (let i = 1; i < 3; i++) assert.equal(resolver.resolve({ item }).pending, true, "file cap takes the short retry path");
  assert.equal(host.calls.filter((q) => q.kind === "release_files").length, 5);
  assert.equal([...host.kvMap.keys()].some((key) => key.endsWith(albumCacheKey(album.id))), false);
  assert.deepEqual(host.calls.filter(q => q.kind === "indexer_search_cancel").map(q => q.searchId), ["pending"]);
});

test("cache-only detail and incomplete search results never delay another track's first Play", () => {
  const album = sampleDiscoveryAlbum();
  const answered = { indexerId: "live", status: "answered", ms: 200 };
  const skipped = { indexerId: "cold", status: "skipped", ms: 0 };
  const release: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "Live",
    nzbUrl: "https://live.test/discovery.nzb",
    size: 430_000_000,
  };
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const inconclusiveAnswers: Array<ReturnType<HostEnv["sources"]["resolve"]>> = [
    { candidates: [], indexers: [skipped] },
    { candidates: [], indexers: [answered, { ...skipped, reason: "paused_backoff" }] },
    { candidates: [], indexers: [answered, { indexerId: "cold", status: "not_attempted" }] },
    { candidates: [], indexers: [] },
    { candidates: [], indexers: [answered], done: false },
    {
      candidates: [{ ...release, title: "Daft Punk - Greatest Hits (2010) [FLAC]" }],
      indexers: [answered, skipped],
    },
  ];

  for (const detailAnswer of inconclusiveAnswers) {
    let detail = true;
    const { env, calls, kvMap } = makeFakeHost({
      onResolve: (q) => {
        if (q.kind === "indexer_search") {
          return detail ? detailAnswer : { candidates: [release], indexers: [answered] };
        }
        if (q.kind === "release_files") {
          return { candidates: [{ ...release, files: album.tracks.map((t, index) => ({
            index, path: `0${index + 1} - ${t.title}.flac`, size: 30_000_000,
          })) }] };
        }
        if (q.kind === "usenet_check") {
          return { candidates: [{ ...release, usenetCheck: { available: true, checked: 8, missing: 0 } }] };
        }
        return { candidates: [] };
      },
    });
    const cache = new KVCache(env);
    cache.set(`album_v2:${album.id}`, album, 60_000);
    const oldPoison = {
      albumId: album.id, resolvedAt: env.now(), expiresAt: env.now() + 60_000, releases: [], negative: true,
    };
    cache.set(`alb_rel_v6:${album.id}`, oldPoison, 60_000);
    cache.set(`sq_v1:${album.id}:daft punk discovery`, { status: "done", at: env.now(), rawCount: 0 }, 60_000);
    const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
    const resolver = new AlbumResolver(env, cache, catalog, settings);
    const detailTrack = trackItemFor(album, 0);
    detailTrack.hints = { ...detailTrack.hints, isrc: "GBDUW0000053" };

    assert.equal(resolver.resolve({ item: detailTrack }).pending, true);
    assert.equal(cache.get(albumCacheKey(album.id)), null);
    assert.equal(cache.get(albumCacheKey("rec-GBDUW0000053")), null);
    assert.equal(kvMap.has(searchMemoKey(album.id, "Daft Punk Discovery")), false);

    // Simulate a fresh negative without provenance and Play on a different runtime worker.
    cache.set(albumCacheKey(album.id), oldPoison, 60_000);
    detail = false;
    const previousSearchCount = calls.filter((q) => q.kind === "indexer_search").length;
    const playCache = new KVCache(env);
    const playResolver = new AlbumResolver(env, playCache, catalog, settings);
    const result = playResolver.resolve({ item: trackItemFor(album, 1) });
    assert.equal(calls.filter((q) => q.kind === "indexer_search").length, previousSearchCount + 1);
    assert.equal(result.sources[0]?.release?.fileHint, "02 - Aerodynamic.flac");

    const upgraded = cache.get(albumCacheKey(album.id), { fresh: true });
    assert.ok(upgraded);
    cache.set(`alb_rel_v6:${album.id}`, upgraded, 60_000);
    cache.delete(albumCacheKey(album.id));
    assert.equal(resolver.resolve({ item: trackItemFor(album, 2) }).sources[0]?.release?.fileHint, "03 - Digital Love.flac");
    assert.equal(calls.filter((q) => q.kind === "indexer_search").length, previousSearchCount + 1);
  }
});

function resolverFor(
  album: CanonicalAlbum,
  onResolve: (q: SourceQuery) => { candidates: SourceCandidate[] },
  { env } = makeFakeHost({ onResolve }),
  releaseSources?: readonly "usenet"[],
) {
  const cache = new KVCache(env);
  cache.set(`album_v2:${album.id}`, album, 60_000);
  const settings = {
    releaseSources,
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  return new AlbumResolver(env, cache, catalog, settings);
}

test("titles: a trailing undefined/null/NaN left by upstream metadata is dropped, real titles stay", () => {
  assert.equal(coreReleaseTitle("Римейкер: undefined"), "Римейкер");
  assert.equal(coreReleaseTitle("Album - null"), "Album");
  assert.equal(coreReleaseTitle("Album (Undefined)"), "Album");
  assert.equal(coreReleaseTitle("Track NaN"), "Track");
  assert.equal(coreReleaseTitle("Song (null)"), "Song");
  assert.equal(coreReleaseTitle("Undefined"), "Undefined");
  assert.equal(coreReleaseTitle("Null"), "Null");
  assert.equal(coreReleaseTitle("Null and Void"), "Null and Void");
  assert.equal(coreReleaseTitle("Undefined Behaviour"), "Undefined Behaviour");
  assert.equal(coreReleaseTitle("Abbey Road"), "Abbey Road");
});

test("titles: real titles ending in the word Null/Undefined/NaN keep it", () => {
  for (const t of ["Not Null", "Return to Null", "Dividing by Null", "Hello Null", "Song - Null", "Song - Undefined", "Song: Null Island", "Song NaN Nation"]) {
    assert.equal(coreReleaseTitle(t), t);
  }
  // The exact lowercase literals are junk after a plain space or a dash too.
  assert.equal(coreReleaseTitle("Song undefined"), "Song");
  assert.equal(coreReleaseTitle("Song - null"), "Song");
  assert.equal(coreReleaseTitle("Track NaN"), "Track");
});

test("a catalog title ending in ': undefined' is searched without the word (real query builder)", () => {
  const album: CanonicalAlbum = { ...sampleDiscoveryAlbum(), id: "al-758425451", artistName: "Квадраты Малевича", title: "Римейкер: undefined", year: 2025 };
  const queries: string[] = [];
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") queries.push(q.query || "");
    return { candidates: [] };
  });
  resolver.resolve({ item: trackItemFor(album, 0) });
  assert.ok(queries.length > 0);
  assert.ok(queries.includes("Квадраты Малевича Римейкер"), queries.join(" | "));
  assert.ok(!queries.some((q) => /undefined/i.test(q) && !/one more time/i.test(q)), queries.join(" | "));
});

test("a real title ending in Null keeps the word in the album query (real query builder)", () => {
  const album: CanonicalAlbum = { ...sampleDiscoveryAlbum(), id: "al-9999001", artistName: "Some Band", title: "Not Null", year: 2020 };
  const queries: string[] = [];
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") queries.push(q.query || "");
    return { candidates: [] };
  });
  resolver.resolve({ item: trackItemFor(album, 0) });
  assert.ok(queries.includes("Some Band Not Null"), queries.join(" | "));
});

test("search text: punctuation and accents in names, and tags a release name never carries", () => {
  assert.equal(indexerQueryText("AC/DC"), "AC DC");
  assert.equal(indexerQueryText("Beyoncé"), "Beyonce");
  assert.equal(indexerQueryText("Guns N' Roses"), "Guns N Roses");
  assert.equal(indexerQueryText("Simon & Garfunkel"), "Simon Garfunkel");
  assert.equal(indexerQueryText("A$AP Rocky"), "ASAP Rocky");
  assert.equal(indexerQueryText("Кино"), "Кино", "letters of other scripts are kept");
  assert.equal(indexerQueryText("Кайно"), "Кайно", "only Latin accents are folded");

  assert.equal(joinedArtistSpelling("AC/DC"), "ACDC");
  assert.equal(joinedArtistSpelling("R.E.M."), "REM");
  assert.equal(joinedArtistSpelling("blink-182"), "blink182");
  assert.equal(joinedArtistSpelling("Daft Punk"), "");

  assert.equal(
    coreReleaseTitle("Flower In A Hurricane (feat. Tame Impala, SZA, King Gizzard & the Lizard Wizard) [From GTAVI: Original Score]"),
    "Flower In A Hurricane"
  );
  assert.equal(coreReleaseTitle("Interstellar (Original Motion Picture Soundtrack)"), "Interstellar");
  assert.equal(coreReleaseTitle("Metallica (Remastered 2021)"), "Metallica");
  assert.equal(coreReleaseTitle("Discovery"), "Discovery");
});

test("search preserves combining marks and retries an original spelling", () => {
  assert.equal(indexerQueryText("ज़िंदगी"), "ज़िंदगी");
  assert.equal(indexerQueryText("Beyonce\u0301"), "Beyonce");
  assert.notEqual(searchMemoKey("album", "Beyonce ज़िंदगी"), searchMemoKey("album", "Beyoncé ज़िंदगी"));
  const album: CanonicalAlbum = { ...sampleDiscoveryAlbum(), artistName: "Beyoncé", title: "ज़िंदगी" };
  const queries: string[] = [];
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") queries.push(q.query || "");
    return { candidates: [] };
  });
  resolver.resolve({ item: trackItemFor(album, 0) });
  assert.deepEqual(queries.slice(0, 2), ["Beyonce ज़िंदगी", "Beyoncé ज़िंदगी"]);
});

test("an artist name with punctuation is searched as words, then as one word", () => {
  const album: CanonicalAlbum = { ...sampleDiscoveryAlbum(), id: "al-9410086", artistName: "AC/DC", title: "Highway to Hell", year: 1979 };
  const queries: string[] = [];
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") queries.push(q.query || "");
    return { candidates: [] };
  });
  resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(queries[0], "AC DC Highway to Hell");
  assert.ok(queries.includes("ACDC Highway to Hell"), `joined spelling is searched too: ${queries.join(" | ")}`);
});

test("a single is searched and matched by its title alone", () => {
  const album: CanonicalAlbum = {
    ...sampleDiscoveryAlbum(),
    id: "al-1119445672",
    artistName: "Justice",
    title: "Flower In A Hurricane (feat. Tame Impala, SZA, King Gizzard & the Lizard Wizard) [From GTAVI: Original Score]",
    year: 2026,
  };
  const queries: string[] = [];
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") queries.push(q.query || "");
    return { candidates: [] };
  });
  resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(queries[0], "Justice Flower In A Hurricane");

  const pre = preScoreAlbumCandidate(
    { title: "Justice-Flower_In_A_Hurricane-SINGLE-WEB-FLAC-2026-GRP", nzbUrl: "https://x.test/1", indexer: "x" },
    { artistName: album.artistName, title: album.title, year: 2026, releaseType: "single", durationSec: 200 },
    "flac_preferred"
  );
  assert.equal(pre.accepted, true, pre.reasons.join(", "));
});

test("a self-titled album ranks the artist's other releases lower", () => {
  const album = { artistName: "Metallica", title: "Metallica (Remastered 2021)", year: 1991, releaseType: "album" as const, durationSec: 3750 };
  const score = (title: string) =>
    preScoreAlbumCandidate({ title, nzbUrl: "https://x.test/1", indexer: "x" }, album, "flac_preferred");

  for (const other of [
    "Metallica - Nothing Else Matters CDM (Wav + Mp3)",
    "Metallica-ReLoad-REMASTERED-24BIT-WEB-FLAC-2026-ENTiTLED",
    "Metallica - Reload (1997) [FLAC 24bit-96kHz]-NICFEIN",
    "Metallica - Master of Puppets (1986) [FLAC]",
    "Metallica.-.S&M.(1999).[FLAC].88",
    "Metallica - (1991) The Unforgiven (CDS)",
    '[2/6] "6711_Disc 2/Disc 2/Metallica - Mandatory Metallica (US Promo CD, Disc 2).flac"',
    '[2/10] "Metallica - One 1989 UK Vertigo METCD5/Metallica - One (Vertigo METCD5).flac"',
  ]) {
    const pre = score(other);
    assert.ok(pre.score < score("Metallica (1991) [FLAC]").score, other);
    assert.match(pre.reasons.join(" "), /self-titled/);
  }
  for (const same of [
    "Metallica-Metallica-REMASTERED-24BIT-WEB-FLAC-2021-ENTiTLED",
    "Metallica - Metallica (1991) [FLAC]",
    "Metallica (1991) [FLAC]",
    "Metallica 1991 Vertigo FLAC",
    "Metallica - The Black Album (1991) FLAC",
    "Metallica.-.Metallica.[1991].[MP3.320].88 [54d0d6b31]",
    "Metallica - 1991 - Metallica (The Black Album) (2001) 96-24 - Metallica - 1991 - Metallica",
  ]) {
    assert.equal(score(same).accepted, true, `${same} is the album`);
  }
  // An album that is not self-titled is unaffected.
  assert.equal(
    preScoreAlbumCandidate(
      { title: "Metallica - Reload (1997) [FLAC]", nzbUrl: "https://x.test/1", indexer: "x" },
      { ...album, title: "Reload", year: 1997 },
      "flac_preferred"
    ).accepted,
    true
  );
});


test("a self-titled album accepts alternate names and reissue years with matching files", () => {
  const album: CanonicalAlbum = { ...sampleDiscoveryAlbum(), id: "al-metallica", artistName: "Metallica", title: "Metallica", year: 1991 };
  for (const title of ["Metallica (Black Album) [FLAC]", "Metallica - 2021 FLAC"]) {
    const candidate = { title, nzbUrl: "https://x.test/black-album" };
    const files = album.tracks.map((track, index) => ({
      index, path: `${index + 1} - ${track.title}.flac`, size: 30_000_000,
    }));
    const resolver = resolverFor(album, (q) => ({
      candidates: q.kind === "indexer_search" ? [candidate] :
        q.kind === "release_files" ? [{ ...candidate, files }] : [],
    }));
    assert.ok(resolver.resolve({ item: trackItemFor(album, 0) }).sources.length > 0, title);
  }
});
function archiveAlbum(id: string, artist: string, title: string, trackTitles: string[], dur: number): CanonicalAlbum {
  const base = sampleDiscoveryAlbum();
  return {
    ...base,
    id,
    artistName: artist,
    title,
    trackCount: trackTitles.length,
    durationSec: trackTitles.length * dur,
    tracks: trackTitles.map((tt, i) => ({
      id: `${id}-t${i}`,
      deezerTrackId: 5000 + i,
      title: tt,
      disc: 1,
      trackNumber: i + 1,
      durationSec: dur,
      explicit: false,
      artistName: artist,
    })),
  };
}

function archiveFallbackSources(album: CanonicalAlbum, title: string, totalBytes: number, idx: number, member?: ReleaseMember) {
  const cand: SourceCandidate = { title, nzbUrl: "https://althub.test/api?t=get&id=55", indexer: "altHUB", size: totalBytes };
  const half = Math.floor(totalBytes / 2);
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [cand] };
    if (q.kind === "release_files") {
      return {
        candidates: [
          {
            ...q.candidate!,
            files: [
              { index: 0, path: "rel.part01.rar", size: half, members: member ? [member] : undefined },
              { index: 1, path: "rel.part02.rar", size: totalBytes - half },
            ],
          },
        ],
      };
    }
    if (q.kind === "usenet_check") {
      return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
    }
    return { candidates: [] };
  });
  let res = resolver.resolve({ item: trackItemFor(album, idx) });
  for (let i = 0; i < 6 && res.pending; i++) res = resolver.resolve({ item: trackItemFor(album, idx) });
  return res.sources.length;
}

test("archive fallback: scopes a named single and preserves low-bitrate albums", () => {
  const names = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i));
  // The release names one distinct track that accounts for a small part of the album.
  const kimo = archiveAlbum("al-kimo", "DJ Kimo", "Dreams", ["Theater Of Dreams", ...names(8, (i) => `Kimo Song Number ${i + 1}`)], 350);
  const kimoTitle = "DJ Kimo EGY-Theater of Dreams-SFR519-16BIT-WEB-FLAC-2024-AFO";
  assert.equal(archiveSingleTrackOf(kimo, kimoTitle), kimo.tracks[0].id);
  assert.equal(archiveFallbackSources(kimo, kimoTitle, 50_000_000, 4), 0, "other tracks refused");
  assert.equal(archiveFallbackSources(kimo, kimoTitle, 50_000_000, 0), 1, "the matching track still gets it");
  const member = { index: 0, path: "01 - Theater Of Dreams.flac", size: 38_000_000, stored: true };
  assert.equal(archiveFallbackSources(kimo, kimoTitle, 50_000_000, 4, member), 0, "one stored track accounts for most archive bytes");
  assert.equal(archiveFallbackSources(kimo, kimoTitle, 200_000_000, 4, member), 1, "the remaining volumes can hold the album");

  // Must accept.
  const thriller = archiveAlbum("al-thr", "Michael Jackson", "Thriller", ["Wanna Be Startin Somethin", "Baby Be Mine", "The Girl Is Mine", "Thriller", "Beat It", "Billie Jean", "Human Nature", "PYT", "The Lady In My Life"], 280);
  assert.equal(archiveSingleTrackOf(thriller, "Michael Jackson-Thriller-CD-FLAC-1982"), null, "title track is not a single");
  assert.equal(archiveFallbackSources(thriller, "Michael Jackson-Thriller-CD-FLAC-1982", 250_000_000, 5), 1);
  const selfTitled = archiveAlbum("al-self", "Band", "Band", ["Band", ...names(9, (i) => `Self Song ${i + 1}`)], 240);
  assert.equal(archiveFallbackSources(selfTitled, "Band-Band-WEB-FLAC-2020", 250_000_000, 3), 1);
  const wave = archiveAlbum("al-wave", "New Wave Band", "Album", names(12, (i) => `Wave Song ${i + 1}`), 240);
  assert.equal(archiveFallbackSources(wave, "New Wave Band-Album-WEB-320-MP3-2020", 110_000_000, 2), 1);
  const promo = archiveAlbum("al-promo", "Band", "Album", names(12, (i) => `Promo Song ${i + 1}`), 240);
  assert.equal(archiveFallbackSources(promo, "Band-Album-PROMO-CD-FLAC-2020", 900_000_000, 2), 1);
  const life = archiveAlbum("al-life", "Band", "Single Life", names(12, (i) => `Life Song ${i + 1}`), 240);
  assert.equal(archiveFallbackSources(life, "Band-Single Life-WEB-FLAC", 400_000_000, 2), 1);
  const f300 = archiveAlbum("al-f300", "Band", "Album", names(12, (i) => `Flac Song ${i + 1}`), 240);
  assert.equal(archiveFallbackSources(f300, "Band-Album-WEB-FLAC-2020", 12 * 240 * 37_500, 2), 1, "FLAC at 300 kbps");
  const mp3 = archiveAlbum("al-128", "Band", "Album", names(12, (i) => `Low Song ${i + 1}`), 210);
  assert.equal(archiveFallbackSources(mp3, "Band-Album-WEB-128-MP3-2024", 40_000_000, 2), 1);

  const quiet = archiveAlbum("al-quiet", "Band", "Quiet", names(5, (i) => `Quiet Song ${i}`), 60);
  assert.equal(archiveFallbackSources(quiet, "Band - Quiet FLAC", 5 * 931_136, 4), 1, "low-bitrate mono FLAC");
  assert.equal(archiveFallbackSources(quiet, "Band - Quiet OPUS", 5 * 60 * 2_000, 4), 1, "16 kbps Opus");
  // Track titles that are generic or short never mark a single.
  const generic = archiveAlbum("al-gen", "Band", "Album", ["Intro", "Home", "Aaa", ...names(6, (i) => `Gen Song ${i + 1}`)], 200);
  assert.equal(archiveSingleTrackOf(generic, "Band-Intro-Home-Aaa-FLAC"), null);
});

test("archive fallback: a peek of volume 1 with 2 audio members does not refuse a big 12-track FLAC album", () => {
  const base = sampleDiscoveryAlbum();
  const album: CanonicalAlbum = {
    ...base,
    id: "al-big12",
    trackCount: 12,
    tracks: Array.from({ length: 12 }, (_, i) => ({
      id: `tr-b${i}`,
      deezerTrackId: 700 + i,
      title: `Discovery Piece ${i + 1}`,
      disc: 1,
      trackNumber: i + 1,
      durationSec: 240,
      explicit: false,
      artistName: "Daft Punk",
    })),
  };
  const cand: SourceCandidate = {
    title: "Daft Punk-Discovery-WEB-FLAC-2001-AFO",
    nzbUrl: "https://althub.test/api?t=get&id=99",
    indexer: "altHUB",
    size: 400_000_000,
  };
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [cand] };
    if (q.kind === "release_files") {
      return {
        candidates: [
          {
            ...q.candidate!,
            files: [
              {
                index: 0,
                path: "dp.part01.rar",
                size: 100_000_000,
                members: [
                  { index: 0, path: "01 - Discovery Piece 1.flac", size: 30_000_000, stored: true },
                  { index: 1, path: "02 - Discovery Piece 2.flac", size: 30_000_000, stored: true },
                ],
              },
              { index: 1, path: "dp.part02.rar", size: 100_000_000 },
              { index: 2, path: "dp.part03.rar", size: 100_000_000 },
              { index: 3, path: "dp.part04.rar", size: 100_000_000 },
            ],
          },
        ],
      };
    }
    if (q.kind === "usenet_check") {
      return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
    }
    return { candidates: [] };
  });
  let res = resolver.resolve({ item: trackItemFor(album, 8) });
  for (let i = 0; i < 6 && res.pending; i++) res = resolver.resolve({ item: trackItemFor(album, 8) });
  assert.equal(res.sources.length, 1, "the fallback still offers the album");
});

function resolveUntilAnswered(resolver: AlbumResolver, item: KindItem) {
  let res = resolver.resolve({ item });
  for (let i = 0; i < 20 && res.pending; i++) res = resolver.resolve({ item });
  return res;
}

// What Ether hands the plugin for a stream_source plugin's lazy release: no hash, magnet or NZB.
const pluginAlbum: SourceCandidate = {
  title: "Daft Punk - Discovery (2001) [FLAC]",
  indexer: "Some Source",
  size: 130_000_000,
  pluginRelease: { plugin: "community.example-source", id: "abc123" },
};

test("a source plugin's album folder is listed and serves the requested track", () => {
  const album = sampleDiscoveryAlbum();
  const files = album.tracks.map((t, i) => ({ index: i, path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`, size: 30_000_000 }));
  const listed: SourceCandidate[] = [];
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [pluginAlbum] };
    if (q.kind === "release_files") {
      listed.push(q.candidate!);
      return { candidates: [{ ...q.candidate!, files }] };
    }
    return { candidates: [] };
  });
  const res = resolveUntilAnswered(resolver, trackItemFor(album, 1));
  assert.equal(res.sources.length, 1, "the plugin's release is offered");
  const src = res.sources[0];
  assert.equal(src.pattern, "release");
  assert.deepEqual(src.release?.candidate?.pluginRelease, { plugin: "community.example-source", id: "abc123" }, "Ether opens it through the plugin");
  assert.equal(src.release?.fileIndex, 1, "by the file's place in the plugin's listing");
  assert.equal(src.release?.file, files[1].path);
  assert.equal(listed[0]?.pluginRelease?.id, "abc123", "release_files is asked with the plugin release");
});

test("a source plugin's release that does not hold the track is not served", () => {
  const album = sampleDiscoveryAlbum();
  const otherAlbum = [
    { index: 0, path: "01 - Something Else.flac", size: 30_000_000 },
    { index: 1, path: "02 - Another Song.flac", size: 30_000_000 },
  ];
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [pluginAlbum] };
    if (q.kind === "release_files") return { candidates: [{ ...q.candidate!, files: otherAlbum }] };
    return { candidates: [] };
  });
  const res = resolveUntilAnswered(resolver, trackItemFor(album, 1));
  assert.equal(res.sources.length, 0, "nothing is offered from a release without the track");
});

for (const format of ["flac", "mp3"]) {
  test(`verified Usenet ${format} remains ahead of a source plugin release, which is listed behind it`, () => {
    const album = sampleDiscoveryAlbum();
    const files = album.tracks.map((t, i) => ({ index: i, path: `${String(i + 1).padStart(2, "0")} - ${t.title}.${format}`, size: 30_000_000 }));
    const usenet: SourceCandidate = { title: `Daft Punk - Discovery (2001) [${format === "flac" ? "FLAC" : "MP3 320"}]`, nzbUrl: "https://althub.test/api?t=get&id=1", indexer: "altHUB", size: 130_000_000 };
    const asked: string[] = [];
    const resolver = resolverFor(album, (q) => {
      if (q.kind === "indexer_search") return { candidates: [pluginAlbum, usenet] };
      if (q.kind === "release_files") {
        asked.push(q.candidate?.pluginRelease ? "plugin" : "usenet");
        return { candidates: [{ ...q.candidate!, files }] };
      }
      if (q.kind === "usenet_check") return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
      return { candidates: [] };
    });
    const res = resolveUntilAnswered(resolver, trackItemFor(album, 0));
    assert.ok(res.sources[0].release?.candidate?.nzbUrl, "the Usenet release is the one offered first");
    assert.deepEqual(asked, ["usenet", "plugin"], "the plugin copy is probed after the Usenet one");
    assert.equal(res.sources.length, 2, "the plugin copy is kept as the fallback");
    assert.ok(res.sources[1].release?.candidate?.pluginRelease, "listed after the Usenet copy");
  });
}

test("with several Usenet candidates, the first verified one answers, the others are skipped and one plugin copy follows", () => {
  const album = sampleDiscoveryAlbum();
  const files = album.tracks.map((t, i) => ({ index: i, path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`, size: 30_000_000 }));
  const usenets: SourceCandidate[] = [1, 2, 3].map((n) => ({ title: `Daft Punk - Discovery (2001) [FLAC] ${n}`, nzbUrl: `https://althub.test/api?t=get&id=${n}`, indexer: "altHUB", size: 130_000_000 - n }));
  const listed: string[] = [];
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [pluginAlbum, ...usenets] };
    if (q.kind === "release_files") {
      listed.push(q.candidate?.pluginRelease ? "plugin" : "usenet");
      return { candidates: [{ ...q.candidate!, files }] };
    }
    if (q.kind === "usenet_check") return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
    return { candidates: [] };
  });
  const res = resolveUntilAnswered(resolver, trackItemFor(album, 0));
  assert.deepEqual(listed, ["usenet", "plugin"], "other Usenet candidates are not probed");
  assert.ok(res.sources[0].release?.candidate?.nzbUrl, "Usenet first");
  assert.ok(res.sources[res.sources.length - 1].release?.candidate?.pluginRelease, "plugin copy after it");
});

test("a failed plugin probe behind a verified Usenet release does not lead to a second plugin probe", () => {
  const album = sampleDiscoveryAlbum();
  const files = album.tracks.map((t, i) => ({ index: i, path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`, size: 30_000_000 }));
  const usenet: SourceCandidate = { title: "Daft Punk - Discovery (2001) [FLAC]", nzbUrl: "https://althub.test/api?t=get&id=1", indexer: "altHUB", size: 130_000_000 };
  const second: SourceCandidate = { ...pluginAlbum, pluginRelease: { plugin: "community.example-source", id: "def456" } };
  let pluginListings = 0;
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [pluginAlbum, second, usenet] };
    if (q.kind === "release_files") {
      if (q.candidate?.pluginRelease) { pluginListings++; return { candidates: [{ ...q.candidate, files: [] }] }; }
      return { candidates: [{ ...q.candidate!, files }] };
    }
    if (q.kind === "usenet_check") return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
    return { candidates: [] };
  });
  const res = resolveUntilAnswered(resolver, trackItemFor(album, 0));
  assert.equal(pluginListings, 1, "one plugin probe only");
  assert.equal(res.sources.length, 1);
  assert.ok(res.sources[0].release?.candidate?.nzbUrl);
});

test("at most one source plugin copy is listed behind a verified Usenet release", () => {
  const album = sampleDiscoveryAlbum();
  const files = album.tracks.map((t, i) => ({ index: i, path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`, size: 30_000_000 }));
  const usenet: SourceCandidate = { title: "Daft Punk - Discovery (2001) [FLAC]", nzbUrl: "https://althub.test/api?t=get&id=1", indexer: "altHUB", size: 130_000_000 };
  const second: SourceCandidate = { ...pluginAlbum, pluginRelease: { plugin: "community.example-source", id: "def456" } };
  let pluginListings = 0;
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [pluginAlbum, second, usenet] };
    if (q.kind === "release_files") {
      if (q.candidate?.pluginRelease) pluginListings++;
      return { candidates: [{ ...q.candidate!, files }] };
    }
    if (q.kind === "usenet_check") return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
    return { candidates: [] };
  });
  const res = resolveUntilAnswered(resolver, trackItemFor(album, 0));
  assert.equal(pluginListings, 1, "only one plugin copy is probed");
  assert.equal(res.sources.filter((x) => x.release?.candidate?.pluginRelease).length, 1);
  assert.ok(res.sources[0].release?.candidate?.nzbUrl, "Usenet first");
});

test("a source plugin's release is still listed when 8 other candidates do not verify, and they keep the usual cap", () => {
  const album = sampleDiscoveryAlbum();
  const files = album.tracks.map((t, i) => ({ index: i, path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`, size: 30_000_000 }));
  // 6 cached Debrid torrents and 5 distinct Usenet posts: 11 candidates that survive ranking, 8 of them probed.
  const torrents: SourceCandidate[] = Array.from({ length: 6 }, (_, i) => ({
    title: `Daft Punk - Discovery (2001) [FLAC] tracker${i}`,
    infoHash: String(i + 1).repeat(40),
    indexer: `Tracker ${i}`,
    seeders: 50 - i,
    size: 130_000_000,
  }));
  const posts: SourceCandidate[] = Array.from({ length: 5 }, (_, i) => ({
    title: `Daft Punk - Discovery (2001) [FLAC] post${i}`,
    nzbUrl: `https://althub.test/api?t=get&id=${i}`,
    indexer: "altHUB",
    size: 130_000_000,
  }));
  const asked = new Set<string>();
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [...torrents, ...posts, pluginAlbum] };
    if (q.kind === "debrid_check") return { candidates: (q.infoHashes || []).map((h) => ({ infoHash: h, cached: true })) };
    if (q.kind === "release_files") {
      if (q.candidate?.pluginRelease) {
        asked.add("plugin");
        return { candidates: [{ ...q.candidate, files }] };
      }
      asked.add(`other:${q.candidate?.infoHash || q.candidate?.nzbUrl}`);
      return { candidates: [{ ...q.candidate!, files: [{ index: 0, path: "readme.txt", size: 10 }] }] };
    }
    return { candidates: [] };
  });
  const res = resolveUntilAnswered(resolver, trackItemFor(album, 0));
  assert.equal([...asked].filter((a) => a.startsWith("other:")).length, 8, "8 other candidates are probed, as before");
  assert.equal(Number(asked.has("plugin")), 1, "the plugin's release is probed after them");
  assert.equal(res.sources.length, 1, "and served");
  assert.ok(res.sources[0].release?.candidate?.pluginRelease);
});

test("capFileListProbes keeps the usual 8 other candidates and gives plugin releases a separate allowance of 4", () => {
  const other = (i: number) => ({ score: 1, cand: { title: `o${i}`, nzbUrl: `https://x.test/${i}` } as SourceCandidate });
  const plug = (i: number) => ({ score: 1, cand: { title: `p${i}`, pluginRelease: { plugin: "community.example-source", id: `r${i}` } } as SourceCandidate });
  const ordered = [...Array.from({ length: 20 }, (_, i) => other(i)), ...Array.from({ length: 6 }, (_, i) => plug(i))];
  const capped = capFileListProbes(ordered);
  assert.deepEqual(capped.filter((x) => !x.cand.pluginRelease).map((x) => x.cand.title), ordered.slice(0, 8).map((x) => x.cand.title), "same 8 as before");
  assert.equal(capped.filter((x) => x.cand.pluginRelease).length, 4);
  assert.deepEqual(capFileListProbes(ordered.slice(0, 20)), ordered.slice(0, 8));
});


test("a source plugin with no files does not suppress the year-qualified Usenet query", () => {
  const album = sampleDiscoveryAlbum();
  const usenet = { title: "Daft Punk - Discovery (2001) [FLAC]", nzbUrl: "https://example.test/1" };
  const files = album.tracks.map((track, index) => ({
    index, path: `${index + 1} - ${track.title}.flac`, size: 30_000_000,
  }));
  const queries: string[] = [];
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") {
      queries.push(q.query || "");
      return { candidates: q.query?.endsWith("2001") ? [usenet] : [pluginAlbum] };
    }
    if (q.kind === "release_files") return { candidates: [{ ...q.candidate!, files: q.candidate?.pluginRelease ? [] : files }] };
    return { candidates: [] };
  });
  const result = resolveUntilAnswered(resolver, trackItemFor(album, 0));
  assert.deepEqual(queries, ["Daft Punk Discovery", "Daft Punk Discovery 2001"]);
  assert.equal(result.sources[0]?.release?.candidate?.nzbUrl, usenet.nzbUrl);
});

test("a source plugin's folder with only some of the album serves the tracks it has", () => {
  const album = sampleDiscoveryAlbum();
  const folder = (id: string, idxs: number[]): { cand: SourceCandidate; files: Array<{ index: number; path: string; size: number }> } => ({
    cand: { title: "Daft Punk - Discovery (2001) [FLAC]", indexer: "SlskSource", size: 60_000_000, pluginRelease: { plugin: "community.slsksource", id } },
    files: idxs.map((ti, i) => ({ index: i, path: `${String(ti + 1).padStart(2, "0")} - ${album.tracks[ti].title}.flac`, size: 30_000_000 })),
  });
  const a = folder("first", [0, 1, 2]);
  const b = folder("second", [3]);
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [a.cand, b.cand] };
    if (q.kind === "release_files") {
      const f = q.candidate?.pluginRelease?.id === "first" ? a.files : b.files;
      return { candidates: [{ ...q.candidate!, files: f }] };
    }
    return { candidates: [] };
  });
  const play = (ti: number) => {
    let r = resolver.resolve({ item: trackItemFor(album, ti) });
    for (let i = 0; i < 8 && r.pending; i++) r = resolver.resolve({ item: trackItemFor(album, ti) });
    return r;
  };
  const second = play(1);
  assert.equal(second.sources.length, 1, "a track the first folder has");
  assert.equal(second.sources[0].release?.candidate?.pluginRelease?.id, "first");
  assert.equal(second.sources[0].release?.fileIndex, 1);
  const fourth = play(3);
  assert.equal(fourth.sources[0]?.release?.candidate?.pluginRelease?.id, "second", "a track only the other folder has");
  assert.equal(fourth.sources[0]?.release?.fileIndex, 0);

  // A Usenet release still has to be the whole album.
  const part = matchAlbumReleaseFiles(album, "Daft Punk - Discovery (2001) [FLAC]", a.files, "flac_preferred");
  assert.equal(part.matched, false);
  assert.equal(matchAlbumReleaseFiles(album, "Daft Punk - Discovery (2001) [FLAC]", a.files, "flac_preferred", { allowPartial: true }).matched, true);
  // A folder of other songs is not this album, however partial it may be.
  const other = [0, 1, 2].map((i) => ({ index: i, path: `0${i + 1} - Some Other Song ${i}.flac`, size: 30_000_000 }));
  assert.equal(matchAlbumReleaseFiles(album, "Daft Punk - Discovery (2001) [FLAC]", other, "flac_preferred", { allowPartial: true }).matched, false);
});

test("a partial folder serves only the tracks it names exactly", () => {
  const titles = ["I Want You", "I Want You (JUNGWON Ver.)", "I Want You (JAY Ver.)", "I Want You (JAKE Ver.)"];
  const album: CanonicalAlbum = {
    ...sampleDiscoveryAlbum(),
    id: "al-1148845481",
    artistName: "ENHYPEN",
    title: "I Want You (ENHYPEN Remix)",
    year: 2026,
    trackCount: titles.length,
    tracks: titles.map((title, i) => ({ id: `tr-${i + 1}`, deezerTrackId: i + 1, title, disc: 1, trackNumber: i + 1, durationSec: 197, explicit: false, artistName: "ENHYPEN" })),
  };
  const file = (name: string, i: number) => ({ index: i, path: name, size: 44_000_000 });
  // The folder of the remix release: every version but the plain song.
  const own = ["01-02. I Want You (JUNGWON Ver.).flac", "01-03. I Want You (JAY Ver.).flac", "01-04. I Want You (JAKE Ver.).flac"].map(file);
  const m = matchAlbumReleaseFiles(album, "(2026) I Want You (ENHYPEN Remix) [FLAC]", own, "flac_preferred", { allowPartial: true });
  assert.equal(m.matched, true);
  assert.deepEqual(Object.keys(m.tracks).sort(), ["tr-2", "tr-3", "tr-4"], "the plain song is not in it");
  assert.equal(m.tracks["tr-2"].file, "01-02. I Want You (JUNGWON Ver.).flac");
  // Another remix set with the same numbering is other recordings.
  const others = ["01-02. I Want You (Holiday Ver.).flac", "01-03. I Want You (Sped Up Ver.).flac", "01-04. I Want You (Slowed Ver.).flac"].map(file);
  assert.equal(matchAlbumReleaseFiles(album, "ENHYPEN - (2026) I Want You (Remix) [FLAC]", others, "flac_preferred", { allowPartial: true }).matched, false);
  // The single holds the plain song and only that.
  const single = matchAlbumReleaseFiles(album, "ENHYPEN - I Want You [FLAC]", [file("01 - I Want You.flac", 0)], "flac_preferred", { allowPartial: true });
  assert.equal(single.matched, true);
  assert.deepEqual(Object.keys(single.tracks), ["tr-1"]);
});

test("a partial folder with files the album does not name serves the tracks it names exactly", () => {
  const album = sampleDiscoveryAlbum();
  // Four files, two of them the album's tracks by exact name, two of another edition's titles.
  const files = [
    { index: 0, path: "01 - One More Time.flac", size: 30_000_000 },
    { index: 1, path: "02 - Aerodynamique.flac", size: 30_000_000 },
    { index: 2, path: "03 - Digital Love.flac", size: 30_000_000 },
    { index: 3, path: "04 - Harder Better Faster Stronger (Remix).flac", size: 30_000_000 },
  ];
  const partial = matchAlbumReleaseFiles(album, "Daft Punk - Discovery [FLAC]", files, "flac_preferred", { allowPartial: true });
  assert.equal(partial.matched, true);
  assert.equal(partial.partial, true);
  // A requested track the folder lacks is not served from it, and no near miss stands in for it.
  assert.deepEqual(Object.keys(partial.tracks).sort(), ["tr-1", "tr-3"]);
  assert.equal(partial.tracks["tr-1"].file, "01 - One More Time.flac");
  assert.equal(partial.tracks["tr-2"], undefined);
  assert.equal(partial.tracks["tr-4"], undefined);
  // Not when most of the folder is something else.
  const mostlyOther = [files[0], ...[1, 2, 3].map((i) => ({ index: i, path: `0${i + 1} - Other Song ${i}.flac`, size: 30_000_000 }))];
  assert.equal(matchAlbumReleaseFiles(album, "Daft Punk - Discovery [FLAC]", mostlyOther, "flac_preferred", { allowPartial: true }).matched, false);
});

test("partial source filenames preserve recording qualifiers and non-Latin letters", () => {
  const album = sampleDiscoveryAlbum();
  album.tracks = album.tracks.map((track, i) => ({
    ...track,
    title: ["Aerodynamic (Clean)", "Intro 夜", "夜", "Digital Love - Reprise"][i],
  }));
  const match = (path: string) => matchAlbumReleaseFiles(
    album, "Daft Punk - Discovery [FLAC]", [{ index: 0, path, size: 30_000_000 }],
    "flac_preferred", { allowPartial: true }
  );
  assert.equal(match("01 - Aerodynamic.flac").matched, false);
  assert.equal(match("02 - Intro 朝.flac").matched, false);
  assert.deepEqual(Object.keys(match("03 - 夜.flac").tracks), [album.tracks[2].id]);
  assert.deepEqual(Object.keys(match("04 - Daft Punk - Digital Love - Reprise.flac").tracks), [album.tracks[3].id]);
});

test("all trailing placeholders are removed from the literal album query", () => {
  const album = { ...sampleDiscoveryAlbum(), artistName: "Beyoncé", title: "Àlbum: undefined (null) NaN" };
  const queries: string[] = [];
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") queries.push(q.query!);
    return { candidates: [] };
  });
  resolveUntilAnswered(resolver, trackItemFor(album, 0));
  assert.ok(queries.includes("Beyoncé Àlbum"), queries.join(" | "));
  assert.ok(queries.every((query) => !/undefined|null|NaN/.test(query)), queries.join(" | "));
});

test("verified MP3 Usenet stays ahead of a higher-scoring FLAC plugin copy", () => {
  const album = sampleDiscoveryAlbum();
  const usenet: SourceCandidate = { title: "Daft Punk - Discovery [MP3 320]", nzbUrl: "https://althub.test/api?t=get&id=1" };
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [pluginAlbum, usenet] };
    if (q.kind === "release_files") {
      const ext = q.candidate?.pluginRelease ? "flac" : "mp3";
      const files = album.tracks.map((t, index) => ({ index, path: `${index + 1} - ${t.title}.${ext}`, size: 12_000_000 }));
      return { candidates: [{ ...q.candidate!, files }] };
    }
    if (q.kind === "usenet_check") return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
    return { candidates: [] };
  });
  const { sources } = resolveUntilAnswered(resolver, trackItemFor(album, 0));
  assert.deepEqual(sources.map((s) => s.release?.candidate?.pluginRelease?.id ?? s.release?.candidate?.nzbUrl), [usenet.nzbUrl, pluginAlbum.pluginRelease?.id]);
});

for (const ordinary of [
  { title: "Daft Punk - Discovery [MP3 320]", nzbUrl: "https://althub.test/api?t=get&id=1" },
  { title: "Daft Punk - Discovery [MP3 320]", infoHash: "a".repeat(40), cached: true },
]) {
  test(`a partial plugin folder only backs up its own tracks behind verified ${ordinary.nzbUrl ? "Usenet" : "debrid"}`, () => {
    const album = sampleDiscoveryAlbum();
    const indexes: number[] = [];
    const resolver = resolverFor(album, (q) => {
      if (q.kind === "indexer_search") return { candidates: [pluginAlbum, ordinary] };
      if (q.kind === "release_files") {
        const plugin = Boolean(q.candidate?.pluginRelease);
        const files = album.tracks.map((t, index) => ({
          index, path: `${index + 1} - ${t.title}.${plugin ? "flac" : "mp3"}`, size: 12_000_000,
        }));
        if (plugin) indexes.push(files[1].index);
        return { candidates: [{ ...q.candidate!, files: plugin ? [files[1]] : files }] };
      }
      if (q.kind === "usenet_check") return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
      return { candidates: [] };
    });
    const covered = resolveUntilAnswered(resolver, trackItemFor(album, 1)).sources;
    assert.deepEqual(covered.map((s) => Boolean(s.release?.candidate?.pluginRelease)), [false, true]);
    assert.equal(covered[1].release?.fileIndex, 1);
    const missing = resolveUntilAnswered(resolver, trackItemFor(album, 0)).sources;
    assert.deepEqual(missing.map((s) => Boolean(s.release?.candidate?.pluginRelease)), [false]);
    assert.deepEqual(indexes, [1]);
  });
}

test("an aborted optional plugin listing cannot discard the verified album", () => {
  const album = sampleDiscoveryAlbum();
  const ordinary: SourceCandidate = { title: "Daft Punk - Discovery [FLAC]", infoHash: "a".repeat(40), cached: true };
  let pluginListings = 0;
  const onResolve = (q: SourceQuery) => {
    if (q.kind === "indexer_search") return { candidates: [pluginAlbum, ordinary] };
    if (q.kind === "release_files") {
      if (q.candidate?.pluginRelease) {
        pluginListings++;
        throw new Error('__ETHER_FAULT__{"code":"deadline_exceeded","message":"deadline"}');
      }
      const files = album.tracks.map((t, index) => ({ index, path: `${index + 1} - ${t.title}.flac`, size: 30_000_000 }));
      return { candidates: [{ ...ordinary, files }] };
    }
    return { candidates: [] };
  };
  const host = makeFakeHost({ onResolve });
  const resolver = resolverFor(album, onResolve, host);
  const item = trackItemFor(album, 0);
  assert.throws(() => resolveUntilAnswered(resolver, item), /deadline_exceeded/);
  const otherWorker = resolverFor(album, onResolve, host);
  const { sources } = resolveUntilAnswered(otherWorker, item);
  assert.deepEqual(sources.map((s) => s.release?.candidate?.infoHash), [ordinary.infoHash]);
  assert.equal(pluginListings, 1);
});

/** The rig's record with its one copy plus extra copies cloned from it: [kind, id, flags]. */
function secondCopyRig(extra: Array<[string, string, Record<string, unknown>?]>) {
  const rig = hostRefusedRig(1);
  const record = rig.cache.get<any>(albumCacheKey(rig.album.id));
  const base = record.releases[0];
  const clones = extra.map(([kind, id, flags]) => ({
    ...base,
    releaseId: id,
    sourceKind: kind,
    candidate: kind === "plugin" ? { ...base.candidate, indexer: "slsksource", pluginRelease: { plugin: "community.slsksource", id } } : base.candidate,
    ...flags,
  }));
  rig.cache.set(albumCacheKey(rig.album.id), { ...record, releases: [base, ...clones] }, 60_000);
  return { ...rig, base, ids: [base.releaseId, ...clones.map((c) => c.releaseId)] };
}

test("second copy: a usenet copy followed by usenet copies leads with a source plugin copy second", () => {
  const { item, resolver, ids } = secondCopyRig([["usenet", "nzb:two"], ["plugin", "plg:community.slsksource:a"]]);
  const res = resolver.resolve({ item });
  assert.deepEqual(res.sources.map((s) => s.id), [ids[0], "plg:community.slsksource:a", "nzb:two"]);
});

test("second copy: two copies of one source keep their order", () => {
  const { item, resolver, ids } = secondCopyRig([["usenet", "nzb:two"]]);
  assert.deepEqual(resolver.resolve({ item }).sources.map((s) => s.id), [ids[0], "nzb:two"]);
});

test("second copy: an archive or unconfirmed debrid guess never takes the second place", () => {
  const { item, resolver, ids } = secondCopyRig([
    ["usenet", "nzb:two"],
    ["debrid", "deb:guess", { isUnconfirmedDebridFallback: true }],
    ["usenet", "nzb:arch", { isArchiveFallback: true }],
  ]);
  assert.deepEqual(resolver.resolve({ item }).sources.map((s) => s.id), [ids[0], "nzb:two", "deb:guess", "nzb:arch"]);
});

// ---- a search the host refuses (unattended) is never a verdict; /resolve answers 404 pending ----

function refusedHost(state: { attended: boolean; plugin?: boolean; emptyAnswered?: boolean; partialSkip?: boolean }) {
  const answered = { indexerId: "nzb1", status: "answered", ms: 100 };
  const slsk: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "SlskSource",
    size: 130_000_000,
    pluginRelease: { plugin: "community.slsksource", id: "peer1" },
  };
  const album = sampleDiscoveryAlbum();
  const onResolve = (q: SourceQuery) => {
    if (q.kind === "indexer_search") {
      if (!state.attended && !state.emptyAnswered) {
        return { candidates: [], indexers: [{ ...answered, status: "skipped", ms: 0 }, { indexerId: "cold", status: "skipped", ms: 0 }] };
      }
      if (state.partialSkip) return { candidates: [], indexers: [answered, { indexerId: "torrent1", status: "skipped", ms: 0 }] };
      return { candidates: state.plugin ? [slsk] : [], indexers: [answered] };
    }
    if (q.kind === "release_files") {
      return { candidates: [{ ...q.candidate, files: album.tracks.map((t, index) => ({ index, path: `0${index + 1} - ${t.title}.flac`, size: 30_000_000 })) }] };
    }
    return { candidates: [] };
  };
  const host = makeFakeHost({ onResolve });
  return { album, ...host, resolver: resolverFor(album, onResolve, host) };
}

test("refused: an unattended search that the host refuses stays pending (404) for any number of calls and stores no verdict", () => {
  const { album, resolver, kvMap } = refusedHost({ attended: false });
  const item = trackItemFor(album, 0);
  for (let i = 0; i < 30; i++) {
    const r = resolver.resolveHttp({ item });
    assert.equal(r.status, 404, `call ${i}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.pending, true);
    assert.deepEqual(r.body.sources, []);
    assert.ok((r.body.retryInMs ?? 0) >= 1000);
  }
  assert.deepEqual(Array.from(kvMap.keys()).filter((k) => k.startsWith("search_retry") || k.startsWith("alb_rel")), []);
});

test("refused: a later call with searches allowed searches afresh and serves a source-plugin copy (200)", () => {
  const state = { attended: false, plugin: true };
  const { album, resolver, calls } = refusedHost(state);
  const item = trackItemFor(album, 0);
  assert.equal(resolver.resolveHttp({ item }).status, 404);
  state.attended = true;
  calls.length = 0;
  let r = resolver.resolveHttp({ item });
  for (let i = 0; i < 20 && r.body.sources.length === 0; i++) r = resolver.resolveHttp({ item });
  assert.equal(r.status, 200);
  assert.equal(r.body.sources[0]?.release?.candidate?.pluginRelease?.plugin, "community.slsksource");
  assert.ok(calls.some((c) => c.kind === "indexer_search"), "a real search was sent");
});

test("refused: a complete empty search still ends with an empty 200 answer", () => {
  const { album, resolver } = refusedHost({ attended: true });
  const item = trackItemFor(album, 0);
  let r = resolver.resolveHttp({ item });
  for (let i = 0; i < 40 && r.body.pending; i++) r = resolver.resolveHttp({ item });
  assert.equal(r.status, 200);
  assert.notEqual(r.body.pending, true);
  assert.deepEqual(r.body.sources, []);
});

test("refused: a search where only some indexers are skipped (a Usenet-only search) is an ordinary answer, never pending forever", () => {
  const { album, resolver } = refusedHost({ attended: true, partialSkip: true });
  const item = trackItemFor(album, 0);
  let r = resolver.resolveHttp({ item });
  for (let i = 0; i < 40 && r.body.pending; i++) r = resolver.resolveHttp({ item });
  assert.equal(r.status, 200);
  assert.notEqual(r.body.pending, true);
  assert.deepEqual(r.body.sources, []);
});

test("a cover album of the requested artist is rejected even when its name holds the album title", () => {
  const album = { artistName: "The Beatles", title: "Abbey Road", year: 1969, releaseType: "album" as const, durationSec: 2820 };
  const accepts = (title: string) => preScoreAlbumCandidate({ title, nzbUrl: "https://x.test/1", indexer: "x" }, album, "flac_preferred").accepted;
  for (const cover of [
    "Roberta Flack Sings The Beatles - Abbey Road (2004) FLAC",
    "Songs of The Beatles - Abbey Road FLAC",
  ]) assert.equal(accepts(cover), false, cover);
  assert.equal(accepts("The Beatles - Abbey Road (1969) [FLAC]"), true);
});

test("a cover phrase rejects only when the requested artist is the one covered", () => {
  const rejects = (rel: string, artistName: string) => isRejectedReleaseForRequest(rel, "Some Album", "album", { artistName }).rejected;
  for (const [rel, artist] of [
    ["Roberta Flack Sings The Beatles", "The Beatles"],
    ["Let It Be Roberta (Roberta Flack Sings The Beatles)", "The Beatles"],
    ["X Sings Beatles", "The Beatles"],
    ["The Music of The Beatles FLAC", "The Beatles"],
    ["Bobby Darin Sings the Ray Charles Songbook", "Ray Charles"],
    ["X Plays Queen - Greatest Hits", "Queen"],
    ["X Sings The Beatles Vol. 2", "The Beatles"],
  ] as const) assert.equal(rejects(rel, artist), true, rel);
  for (const [rel, artist] of [
    ["Roberta Flack Sings Love Songs", "Love"],
    ["X Sings Queen of Soul", "Queen"],
    ["X Sings Yes Please", "Yes"],
    ["Nina Simone Sings the Blues", "Nina Simone"],
    ["Nina.Simone.Sings.The.Blues", "Nina Simone"],
    ["Bobby Darin Sings the Ray Charles Songbook", "Bobby Darin"],
    ["Billie Holiday - Lady Sings The Blues", "Billie Holiday"],
  ] as const) assert.equal(rejects(rel, artist), false, rel);
  // without an artist the rule does not apply
  assert.equal(isRejectedReleaseForRequest("Roberta Flack Sings The Beatles", "Some Album", "album").rejected, false);
});

test("a cover release already in the album record (saved before the cover check) is never served", () => {
  const { album, item, resolver, cache, first } = hostRefusedRig(1);
  const record = cache.get<any>(albumCacheKey(album.id));
  const cover = {
    ...record.releases[0],
    releaseId: "nzb:https://indexer.example/cover.nzb",
    candidate: { ...record.releases[0].candidate, title: "Other Singer Sings Daft Punk (2012) FLAC" },
  };
  cache.set(albumCacheKey(album.id), { ...record, releases: [cover, ...record.releases] }, 60_000);
  const ids = resolver.resolve({ item }).sources.map((s) => s.id);
  assert.deepEqual(ids, [first.sources[0].id]);
});

test("cover albums: a requested album whose own title names its artist that way is not a cover", () => {
  const r = isRejectedReleaseForRequest("Various - Songs Of Leonard Cohen (2004) [FLAC]", "Songs of Leonard Cohen", "album", {
    artistName: "Leonard Cohen",
  });
  assert.equal(r.rejected, false);
});

test("second copy: a partial plugin folder does not jump ahead of a second full verified release", () => {
  const { item, resolver, ids } = secondCopyRig([
    ["usenet", "nzb:two"],
    ["plugin", "plg:community.slsksource:partial", { partial: true }],
  ]);
  assert.deepEqual(
    resolver.resolve({ item }).sources.map((s) => s.id),
    [ids[0], "nzb:two", "plg:community.slsksource:partial"]
  );
});

test("second copy: a full plugin copy still takes second place when a partial plugin copy appears before it", () => {
  const { item, resolver, ids } = secondCopyRig([
    ["usenet", "nzb:two"],
    ["plugin", "plg:community.slsksource:partial", { partial: true }],
    ["plugin", "plg:community.slsksource:full"],
  ]);
  assert.deepEqual(
    resolver.resolve({ item }).sources.map((s) => s.id),
    [ids[0], "plg:community.slsksource:full", "nzb:two", "plg:community.slsksource:partial"]
  );
});

test("partial folder: verifying a partial plugin folder does not short-circuit probing a full verified release", () => {
  const album = sampleDiscoveryAlbum();
  const partialPlugin: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "SlskSource",
    size: 120_000_000,
    pluginRelease: { plugin: "community.slsksource", id: "peer-partial" },
  };
  const fullUsenet: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "Example Indexer",
    nzbUrl: "https://indexer.example/api?t=get&id=full-album",
    size: 300_000_000,
  };
  let clock = 1_760_000_000_000;
  const onResolve = (q: SourceQuery) => {
    if (q.kind === "indexer_search") {
      clock += 200;
      return { candidates: [partialPlugin, fullUsenet] };
    }
    if (q.kind === "release_files") {
      if (q.candidate?.pluginRelease) {
        // Consumes >900ms so the Usenet guard would have fired if partial counted as verified.
        clock += 1000;
        return {
          candidates: [{
            ...q.candidate,
            files: [
              { index: 0, path: "01 - One More Time.flac", size: 30_000_000 },
              { index: 1, path: "02 - Aerodynamique.flac", size: 30_000_000 },
              { index: 2, path: "03 - Digital Love.flac", size: 30_000_000 },
              { index: 3, path: "04 - Harder Better Faster Stronger (Remix).flac", size: 30_000_000 },
            ],
          }],
        };
      }
      clock += 200;
      return {
        candidates: [{
          ...q.candidate!,
          files: album.tracks.map((t, idx) => ({
            index: idx,
            path: `0${idx + 1} - ${t.title}.flac`,
            size: 30_000_000,
          })),
        }],
      };
    }
    if (q.kind === "usenet_check") {
      return { candidates: [{ ...q.candidate!, usenetCheck: { available: true, checked: 8, missing: 0, cached: false } }] };
    }
    return { candidates: [] };
  };
  const host = makeFakeHost({ onResolve });
  host.env.now = () => clock;
  const cache = new KVCache(host.env);
  cache.set(`album_v2:${album.id}`, album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
    releaseSources: ["plugin", "usenet", "debrid"] as const,
  };
  const catalog = new MusicCatalog(host.env, cache, new DeezerClient(host.env, cache), new MusicBrainzClient(host.env, cache), settings);
  const resolver = new AlbumResolver(host.env, cache, catalog, settings);

  // Track 1 (present in both): full Usenet release must be probed and ranked ahead of partial plugin folder.
  const t1 = resolveUntilAnswered(resolver, trackItemFor(album, 0));
  assert.equal(t1.sources[0]?.release?.candidate?.nzbUrl, fullUsenet.nzbUrl);
  assert.equal(t1.sources[1]?.release?.candidate?.pluginRelease?.id, "peer-partial");
  // Track 2 (absent from partial folder): served cleanly from the full Usenet release without missing-track fallback.
  const t2 = resolver.resolve({ item: trackItemFor(album, 1) });
  assert.equal(t2.sources[0]?.release?.candidate?.nzbUrl, fullUsenet.nzbUrl);
});

test("refused: an early-returning search with pending indexers is not treated as refused", () => {
  assert.equal(
    searchRefused({
      candidates: [],
      done: false,
      pending: [{ indexerId: "nzb1" }],
      indexers: [{ indexerId: "tor1", status: "skipped", ms: 0 }],
    }),
    false
  );
  const album = sampleDiscoveryAlbum();
  const onResolve = (q: SourceQuery) => {
    if (q.kind === "indexer_search") {
      return {
        candidates: [],
        done: false,
        pending: [{ indexerId: "nzb1" }],
        indexers: [{ indexerId: "tor1", status: "skipped", ms: 0 }],
      };
    }
    return { candidates: [] };
  };
  const host = makeFakeHost({ onResolve });
  const resolver = resolverFor(album, onResolve, host);
  const res = resolver.resolveHttp({ item: trackItemFor(album, 0) });
  assert.equal(res.status, 200);
  assert.equal(res.body.pending, true);
});

test("refused: stops after the first refused query variant instead of firing remaining variants", () => {
  const album: CanonicalAlbum = {
    ...sampleDiscoveryAlbum(),
    artistName: "AC/DC",
    title: "Discovery: Collector's Edition",
  };
  const onResolve = (q: SourceQuery) => {
    if (q.kind === "indexer_search") {
      return {
        candidates: [],
        indexers: [{ indexerId: "nzb1", status: "skipped", ms: 0 }],
      };
    }
    return { candidates: [] };
  };
  const host = makeFakeHost({ onResolve });
  const resolver = resolverFor(album, onResolve, host);
  const res = resolver.resolveHttp({ item: trackItemFor(album, 0) });
  assert.equal(res.status, 404);
  assert.equal(res.body.pending, true);
  assert.equal(host.calls.filter((c) => c.kind === "indexer_search").length, 1);
});

test("refused: a refused Scene-FTP backoff helper search does not turn a cached negative album into 404 pending", () => {
  const album = sampleDiscoveryAlbum();
  const onResolve = (q: SourceQuery) => {
    if (q.kind === "indexer_search") {
      return {
        candidates: [],
        indexers: [{ indexerId: "nzb1", status: "skipped", ms: 0 }],
      };
    }
    return { candidates: [] };
  };
  const host = makeFakeHost({ onResolve });
  const cache = new KVCache(host.env);
  cache.set(`album_v2:${album.id}`, album, 60_000);
  const now = host.env.now();
  cache.set(
    albumCacheKey(album.id),
    { albumId: album.id, resolvedAt: now, expiresAt: now + 60_000, releases: [], negative: true, completedSearch: true },
    60_000
  );
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
    playbackSources: ["webdav", "releases"] as Array<"webdav" | "releases">,
  };
  const catalog = new MusicCatalog(host.env, cache, new DeezerClient(host.env, cache), new MusicBrainzClient(host.env, cache), settings);
  const fakeWebdav = {
    start: () => true,
    feedLookupBackoff: { stage: 0, retryAt: now + 30_000 },
    missingFolderUntil: undefined,
    searchRetryAt: undefined,
    searchSkipReason: undefined,
    chosenFolder: undefined,
    credentialMs: 0,
    sessionMs: 0,
    searchMs: 0,
    searchProcessingMs: 0,
    folderListingMs: 0,
    folderListingRequests: 0,
    listingProcessingMs: 0,
    cachedAlbumFolders: () => [],
    cachedTrackSources: () => [],
    folders: () => [],
    legacyFolders: () => [],
    searchBudgetMs: () => 800,
    foldersFromReleaseNames: () => [],
    isLosslessFolder: () => true,
  } as unknown as WebDAVSource;
  const resolver = new AlbumResolver(host.env, cache, catalog, settings, undefined, fakeWebdav);
  const res = resolver.resolveHttp({ item: trackItemFor(album, 0) });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.sources, []);
});

test("cover albums: buildTrackSources still serves an artist's own album whose title names the artist", () => {
  const album: CanonicalAlbum = {
    ...sampleDiscoveryAlbum(),
    id: "al-cohen-1",
    artistName: "Leonard Cohen",
    title: "Songs of Leonard Cohen",
  };
  const relCand: SourceCandidate = {
    title: "Leonard Cohen - Songs of Leonard Cohen (1967) [FLAC]",
    indexer: "Example Indexer",
    nzbUrl: "https://indexer.example/api?t=get&id=cohen-1",
    size: 250_000_000,
  };
  const host = makeFakeHost();
  const cache = new KVCache(host.env);
  cache.set(`album_v2:${album.id}`, album, 60_000);
  const now = host.env.now();
  cache.set(
    albumCacheKey(album.id),
    {
      albumId: album.id,
      resolvedAt: now,
      expiresAt: now + 60_000,
      releases: [{
        releaseId: `nzb:${relCand.nzbUrl}`,
        sourceKind: "usenet",
        qualityTier: "flac",
        codec: "flac",
        mime: "audio/flac",
        label: "FLAC · Usenet",
        score: 120,
        candidate: relCand,
        tracks: Object.fromEntries(
          album.tracks.map((t, idx) => [t.id, { fileIndex: idx, file: `0${idx + 1} - ${t.title}.flac`, size: 30_000_000, mime: "audio/flac", confidence: 1 }])
        ),
      }],
    },
    60_000
  );
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(host.env, cache, new DeezerClient(host.env, cache), new MusicBrainzClient(host.env, cache), settings);
  const resolver = new AlbumResolver(host.env, cache, catalog, settings);

  // Served with albumTitle in hints
  const withHint = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(withHint.sources[0]?.id, `nzb:${relCand.nzbUrl}`);
  // Also served when albumTitle is omitted from item hints/fields (resolved via album_v2 cache)
  const bareItem = trackItemFor(album, 0);
  delete (bareItem.hints as Record<string, unknown>).albumTitle;
  const withoutHint = resolver.resolve({ item: bareItem });
  assert.equal(withoutHint.sources[0]?.id, `nzb:${relCand.nzbUrl}`);
});

test("cover albums: artist's own cover-phrased album title with subtitle continuation is not rejected", () => {
  const r = isRejectedReleaseForRequest(
    "Leonard Cohen - Songs of Leonard Cohen (Live in London) (2009) [FLAC]",
    "Songs of Leonard Cohen Live in London",
    "album",
    { artistName: "Leonard Cohen" }
  );
  assert.equal(r.rejected, false);
});

test("cover albums: diacritics are folded and Various Artists is never treated as a covered artist", () => {
  assert.equal(
    isRejectedReleaseForRequest("Other Singer Sings Beyoncé (2020) [FLAC]", "Renaissance", "album", {
      artistName: "Beyoncé",
    }).rejected,
    true
  );
  assert.equal(
    isRejectedReleaseForRequest("Other Singer Sings Björk - Homogenic [FLAC]", "Homogenic", "album", {
      artistName: "Björk",
    }).rejected,
    true
  );
  assert.equal(
    isRejectedReleaseForRequest("Sampler Sings Various Artists (2020) [FLAC]", "Soundtrack", "album", {
      artistName: "Various Artists",
    }).rejected,
    false
  );
});

test("deferred usenet_check: resumed slice runs the check even after slow KV startup past 900ms", () => {
  const album = sampleDiscoveryAlbum();
  const rar: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "Example Indexer",
    nzbUrl: "https://indexer.example/api?t=get&id=slow-resume-rar",
    size: 430_000_000,
  };
  let clock = 1_760_000_000_000;
  let slowKvStageRead = false;
  const host = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        clock += 200;
        return { candidates: [rar] };
      }
      if (q.kind === "release_files") {
        clock += 1800; // past USENET_CHECK_START_CUTOFF_MS so usenet_check defers
        return {
          candidates: [{
            ...q.candidate!,
            files: [{
              index: 0,
              path: "discovery.part01.rar",
              size: 100_000_000,
              members: album.tracks.map((t, idx) => ({
                index: idx,
                path: `${String(idx + 1).padStart(2, "0")} - ${t.title}.flac`,
                size: 30_000_000,
              })),
            }],
          }],
        };
      }
      if (q.kind === "usenet_check") {
        clock += 500;
        return { candidates: [{ ...rar, usenetCheck: { available: true, checked: 16, missing: 0, cached: false } }] };
      }
      return { candidates: [] };
    },
  });
  host.env.now = () => clock;
  const origGet = host.env.kv.get;
  host.env.kv.get = (k: string) => {
    const val = origGet(k);
    if (slowKvStageRead && k.startsWith("alb_stage_")) {
      // Simulate slow KV read / startup taking 1000ms (> 900ms Usenet pre-guard) on the resumed slice.
      clock += 1000;
    }
    return val;
  };
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const makeResolver = () => {
    const cache = new KVCache(host.env);
    cache.set(`album_v2:${album.id}`, album, 60_000);
    const catalog = new MusicCatalog(host.env, cache, new DeezerClient(host.env, cache), new MusicBrainzClient(host.env, cache), settings);
    return new AlbumResolver(host.env, cache, catalog, settings);
  };

  // Slice 1: lists & matches, then defers usenet_check into KV stage.
  const s1 = makeResolver().resolve({ item: trackItemFor(album, 0) });
  assert.equal(s1.pending, true);
  assert.equal(host.calls.filter((q) => q.kind === "usenet_check").length, 0);

  // Slice 2 (fresh worker/restart with slow KV stage read >900ms): must still execute the resumed usenet_check.
  slowKvStageRead = true;
  const s2 = makeResolver().resolve({ item: trackItemFor(album, 0) });
  assert.equal(s2.pending, undefined);
  assert.equal(s2.sources[0]?.release?.candidate?.nzbUrl, rar.nzbUrl);
  assert.equal(host.calls.filter((q) => q.kind === "usenet_check").length, 1);
  assert.equal(host.calls.filter((q) => q.kind === "release_files").length, 1);
});

test("deferred usenet_check: switching to lossless_only does not reuse a kept lossy match on resume", () => {
  const album = sampleDiscoveryAlbum();
  const mp3Rar: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [MP3 320]",
    indexer: "Example Indexer",
    nzbUrl: "https://indexer.example/api?t=get&id=mp3-rar",
    size: 120_000_000,
  };
  let clock = 1_760_000_000_000;
  const host = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        clock += 200;
        return { candidates: [mp3Rar] };
      }
      if (q.kind === "release_files") {
        clock += 1800;
        return {
          candidates: [{
            ...q.candidate!,
            files: [{
              index: 0,
              path: "discovery.part01.rar",
              size: 60_000_000,
              members: album.tracks.map((t, idx) => ({
                index: idx,
                path: `${String(idx + 1).padStart(2, "0")} - ${t.title}.mp3`,
                size: 10_000_000,
              })),
            }],
          }],
        };
      }
      if (q.kind === "usenet_check") {
        return { candidates: [{ ...mp3Rar, usenetCheck: { available: true, checked: 8, missing: 0, cached: false } }] };
      }
      return { candidates: [] };
    },
  });
  host.env.now = () => clock;
  const baseSettings = {
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const runWithPref = (qualityPreference: "flac_preferred" | "lossless_only") => {
    const settings = { ...baseSettings, qualityPreference };
    const cache = new KVCache(host.env);
    cache.set(`album_v2:${album.id}`, album, 60_000);
    const catalog = new MusicCatalog(host.env, cache, new DeezerClient(host.env, cache), new MusicBrainzClient(host.env, cache), settings);
    return new AlbumResolver(host.env, cache, catalog, settings).resolve({ item: trackItemFor(album, 0) });
  };

  // Slice 1 under flac_preferred defers the MP3 RAR with its kept match.
  const s1 = runWithPref("flac_preferred");
  assert.equal(s1.pending, true);
  // Slice 2 after switching to lossless_only must reject the lossy archive rather than reusing the kept match.
  const s2 = runWithPref("lossless_only");
  assert.deepEqual(s2.sources, []);
  assert.equal(host.calls.filter((q) => q.kind === "usenet_check").length, 0);
});
