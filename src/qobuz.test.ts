import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createHandler } from "./index.ts";
import { matchTrack, parseAppCredentials } from "./qobuz.ts";
import { albumCacheKey } from "./resolver.ts";
import type { HostEnv, HttpFetchRequest, KindItem, KindResolveResponse } from "./types.ts";

const recorded = JSON.parse(readFileSync(new URL("../tests/qobuz-recordings.json", import.meta.url), "utf8"));
const mono: KindItem = {
  id: "tr-1", level: "track", parentId: "al-1", title: "So What (Mono Version)",
  hints: { artistName: "Miles Davis", albumTitle: "Kind of Blue (Mono)", durationSec: 547, isrc: "USSM11304993" },
};
const live: KindItem = {
  id: "tr-2", level: "track", parentId: "al-2", title: "2 + 2 = 5 (Live at Earls Court)",
  hints: { artistName: "Radiohead", albumTitle: "Com Lag: 2+2=5", durationSec: 215,
    disc: 1, trackNumber: 1, upc: "0634904080853", isrc: "GBAYE0400331" },
};
const initialApp = "111111111";
const refreshedApp = "222222222";
const oldSeed = "old-test-signing-material";
const newSeed = "new-test-signing-material";
const hash = (s: string) => createHash("md5").update(s).digest("hex");
const setupPath = "/ether/v1/setup/test-qobuz";
const ok = (data: unknown) => ({ status: 200, body: JSON.stringify(data) });
const fail = (status: number, message: string) => ({ status, body: JSON.stringify({ status: "error", message }) });

function playerBundle(app: string, seed: string): string {
  const encoded = Buffer.from(seed).toString("base64");
  return `production:{api:{appId:"${app}"}}; s.initialSeed("${encoded.slice(0, 8)}",window.utimezone.london);` +
    `{name:"Europe/London",info:"${encoded.slice(8)}",extras:"${"a".repeat(44)}"}`;
}

function fixtureHost() {
  let now = 1_800_000_000_000;
  let bundleLoads = 0;
  const settings: Record<string, unknown> = {};
  const secrets = new Map<string, string>([["qobuzToken", "fixture-owner-token"]]);
  const kv = new Map<string, string>();
  const calls: HttpFetchRequest[] = [];
  const formats: number[] = [];
  const sourceQueries: string[] = [];
  const options = {
    app: initialApp, seed: oldSeed, rejectApp: false, rejectSeed: false, rejectToken: false,
    rejectDerivedToken: false, region: false, tier: false, outage: false, sceneOutage: false, fileOverride: {},
  };

  const host: HostEnv = {
    now: () => now,
    log: () => {},
    settings: { get: () => settings },
    kv: { get: (key) => kv.get(key) ?? null, put: (key, value) => { kv.set(key, value); },
      delete: (key) => { kv.delete(key); }, list: (prefix = "") => [...kv.keys()].filter((key) => key.startsWith(prefix)) },
    secret: {
      get: (key) => options.sceneOutage && key === "webdavPassword" ? String(now) : secrets.get(key) || "",
      set: (key, value, ttl) => {
        if (value) {
          assert.ok(ttl > 0);
          secrets.set(key, value);
        } else secrets.delete(key);
      },
    },
    sources: { resolve: (request) => { sourceQueries.push(request.kind); return { candidates: [] }; } },
    http: { fetch: (request) => {
      calls.push(request);
      const url = new URL(request.url);
      if (options.sceneOutage && url.hostname === "scene-ftp.com") {
        if (url.pathname === "/api/auth/login") {
          return { status: 200, headers: { "Set-Cookie": "mock_session=fixture; Path=/" }, body: '{"success":true}' };
        }
        if (url.pathname === "/api/auth/session") return { status: 200, body: '{"authenticated":true}' };
        return { status: 503, body: "" };
      }
      if (url.hostname === "play.qobuz.com") {
        if (url.pathname === "/login") {
          return { status: 200, body: '<script defer src="/resources/1.2.3-b123/bundle.js"></script>' };
        }
        assert.equal(url.pathname, "/resources/1.2.3-b123/bundle.js");
        bundleLoads++;
        return { status: 200, body: playerBundle(options.app, options.seed) };
      }
      assert.equal(url.hostname, "www.qobuz.com");
      if (options.outage) throw new Error('__ETHER_FAULT__{"code":"timeout","message":"host call timed out"}');
      if (options.rejectApp && request.headers?.["X-App-Id"] !== options.app) {
        return fail(400, "Invalid or missing app_id parameter (app_id)");
      }
      if (url.pathname.endsWith("/user/login")) {
        assert.equal(request.method, "POST");
        assert.equal(url.search, "");
        const values = new URLSearchParams(request.body);
        assert.equal(values.get("email"), "fixture@example.invalid");
        assert.equal(values.get("password"), hash(secrets.get("qobuzPassword")!));
        return ok({ user_auth_token: options.rejectDerivedToken ? "fixture-new-session" : "fixture-session" });
      }
      const token = request.headers?.["X-User-Auth-Token"];
      assert.ok(token);
      if (options.rejectToken || (options.rejectDerivedToken && token === "fixture-session")) {
        return fail(401, "User authentication is required.");
      }
      if (url.pathname.endsWith("/user/get")) return ok({ id: 123 });
      if (url.pathname.endsWith("/album/get")) {
        assert.equal(url.searchParams.get("album_id"), recorded.album.upc);
        return ok(recorded.album);
      }
      if (url.pathname.endsWith("/track/search")) return ok({ tracks: recorded.tracks });
      assert.ok(url.pathname.endsWith("/track/getFileUrl"), request.url);
      const id = url.searchParams.get("track_id");
      const fmt = Number(url.searchParams.get("format_id"));
      const ts = url.searchParams.get("request_ts");
      const sig = url.searchParams.get("request_sig");
      formats.push(fmt);
      assert.equal(url.searchParams.get("intent"), "stream");
      assert.equal(ts, String(now / 1000));
      const signed = (seed: string) => hash(`trackgetFileUrlformat_id${fmt}intentstreamtrack_id${id}${ts}${seed}`);
      if (options.rejectSeed && sig === signed(oldSeed)) return fail(400, "Invalid request signature");
      assert.equal(sig, signed(options.seed));
      if (options.region) return fail(403, "Track not available in your territory");
      if (options.tier && fmt > 5) return fail(403, "Format restricted by subscription");
      return ok({ ...recorded.files[`${id}-${fmt}`], ...options.fileOverride });
    } },
  };
  const handle = createHandler(host);
  const resolve = (item = mono, exclude: string[] = [], source?: string) => handle({
    method: "POST", path: "/ether/v1/kinds/music/resolve", body: { item, source, client: { exclude } },
  }).body as KindResolveResponse;

  const cacheFallback = (item = mono) => {
    const release = (id: "usenet" | "debrid") => ({
      releaseId: id, sourceKind: id, label: id, mime: "audio/mpeg", qualityTier: "lossy",
      candidate: id === "usenet"
        ? { title: id, nzbUrl: "https://source.invalid/test.nzb" }
        : { title: id, infoHash: "a".repeat(40), cached: true },
      tracks: { [item.id]: { fileIndex: 0, file: "track.mp3", size: 3_700_000 } },
    });
    kv.set(albumCacheKey(item.parentId!), JSON.stringify({
      exp: now + 60_000,
      v: { albumId: item.parentId, resolvedAt: now, expiresAt: now + 60_000,
        releases: [release("usenet"), release("debrid")] },
    }));
  };

  return { handle, resolve, cacheFallback, settings, secrets, kv, calls, formats, sourceQueries, options,
    bundleLoads: () => bundleLoads, advance: (ms = 31_000) => { now += ms; } };
}

test("matches a recorded ISRC and refuses the stereo version and ambiguous name matches", () => {
  assert.equal(matchTrack(recorded.tracks.items, mono)?.id, 20273753);
  const withoutCode = { ...mono, hints: { ...mono.hints, isrc: "" } };
  const recordedMono = recorded.tracks.items[1];
  assert.equal(matchTrack(recorded.tracks.items, withoutCode)?.id, 20273753);
  assert.equal(matchTrack(recorded.tracks.items, { ...withoutCode, title: "So What" }), undefined);
  assert.equal(matchTrack([{ ...recordedMono, duration: 550 }], withoutCode), undefined);
  assert.equal(matchTrack([{ ...recordedMono, performer: { name: "Other artist" } }], withoutCode), undefined);
  assert.equal(matchTrack([recordedMono, { ...recordedMono, id: 99 }], withoutCode), undefined);
  assert.equal(matchTrack([recordedMono], { ...mono, hints: { ...mono.hints, isrc: "USSM15900113" } }), undefined);
});

test("uses the album UPC and checks disc and track when the ISRC is absent", () => {
  const f = fixtureHost();
  const noIsrc = { ...live, hints: { ...live.hints, isrc: "" } };
  assert.equal(f.resolve(noIsrc).sources[0]?.id, "qobuz");
  assert.deepEqual(f.formats, [27]);
  assert.equal(f.calls.some(({ url }) => url.includes("/track/search")), false);
  assert.equal(matchTrack(recorded.album.tracks.items,
    { ...noIsrc, hints: { ...noIsrc.hints, disc: 2 } }, recorded.album), undefined);
});

test("uses Qobuz before cached releases, signs each playback, and preserves existing fallback order", () => {
  const f = fixtureHost();
  f.cacheFallback();
  const first = f.resolve().sources[0];
  assert.equal(first.id, "qobuz");
  assert.equal(first.mime, "audio/flac");
  assert.equal(first.expiresAt, 1800000030);
  f.advance();
  assert.equal(f.resolve().sources[0]?.expiresAt, 1800000061);
  assert.equal(f.bundleLoads(), 1);
  const before = f.calls.length;
  const fallback = f.resolve(mono, ["qobuz"]).sources;
  assert.equal(f.calls.length, before);
  assert.deepEqual(fallback.map((source) => source.label), ["debrid", "usenet"]);
  for (const patch of [{ region: true }, { region: false, outage: true }]) {
    Object.assign(f.options, patch);
    assert.deepEqual(f.resolve().sources, fallback);
  }
  f.secrets.delete("qobuzToken");
  assert.deepEqual(f.resolve().sources, fallback);
  assert.deepEqual(f.sourceQueries, []);
});

test("Scene-FTP outage preserves Qobuz priority over a saved MP3 on a source-specific retry", () => {
  const f = fixtureHost();
  f.options.sceneOutage = true;
  f.settings.webdavUsername = "fixture";
  f.settings.playbackSources = ["webdav", "qobuz", "releases"];
  f.cacheFallback();
  f.kv.set("album_v2:al-1", JSON.stringify({
    exp: 1_800_000_060_000,
    v: { id: mono.parentId, artistName: "Fixture Artist", title: "Fixture Album", tracks: [{ id: mono.id }] },
  }));

  assert.equal(f.resolve(mono, [], "scene-ftp").retryInMs, 1000);
  f.advance(1000);
  const response = f.resolve(mono, [], "scene-ftp");
  assert.equal(response.pending, undefined);
  assert.equal(response.sources[0]?.id, "qobuz");
  assert.match(response.reason ?? "", /Scene-FTP was skipped/);
  assert.equal(f.resolve().sources[0]?.id, "qobuz");
});

test("matches a single-disc catalogue track to a verified UPC with two discs", () => {
  const artist = "Fixture Artist";
  const album = { id: "fixture", upc: "123456789012", title: "Fixture Album" };
  const track = (id: number, disc: number, number: number, title: string, duration: number) => ({
    id, title, duration, streamable: true, performer: { name: artist }, media_number: disc, track_number: number,
  });
  const candidates = [
    track(1, 1, 1, "Opener", 240),
    track(2, 1, 2, "Reprise", 180),
    track(3, 2, 1, "Reprise", 120),
  ];
  const item: KindItem = {
    id: "tr-fixture", level: "track", title: "Reprise",
    hints: { artistName: artist, upc: album.upc, disc: 1, trackNumber: 3, durationSec: 120 },
  };
  assert.equal(matchTrack(candidates, item, album)?.id, 3);
  assert.equal(matchTrack(candidates, { ...item, hints: { ...item.hints, disc: 3 } }, album), undefined);
});

test("requests the chosen format and only retries at lower quality for a subscription restriction", () => {
  const cd = fixtureHost();
  cd.settings.qobuzQuality = "cd";
  assert.equal(cd.resolve().sources[0]?.mime, "audio/flac");
  assert.deepEqual(cd.formats, [6]);
  const mp3 = fixtureHost();
  mp3.settings.qobuzQuality = "mp3";
  assert.equal(mp3.resolve().sources[0]?.mime, "audio/mpeg");
  assert.deepEqual(mp3.formats, [5]);
  const restricted = fixtureHost();
  restricted.options.tier = true;
  assert.equal(restricted.resolve().sources[0]?.mime, "audio/mpeg");
  assert.deepEqual(restricted.formats, [27, 7, 6, 5]);
  const region = fixtureHost();
  region.options.region = true;
  assert.deepEqual(region.resolve().sources, []);
  assert.deepEqual(region.formats, [27]);
});

test("rejects samples and unlisted hosts without retrying lower formats", () => {
  for (const fileOverride of [{ sample: true }, { duration: 30 }, { track_id: 17 },
    { url: "https://streaming-qobuz-std.akamaized.net/file?etsp=1799999999" },
    { url: "https://streaming-qobuz-std.akamaized.net.evil.invalid/file?x=1" }]) {
    const f = fixtureHost();
    f.options.fileOverride = fileOverride;
    assert.deepEqual(f.resolve().sources, []);
    assert.deepEqual(f.formats, [27]);
  }
});

test("rediscovers rotated app IDs and signing secrets without keeping credentials in KV", () => {
  assert.deepEqual(parseAppCredentials(playerBundle(initialApp, oldSeed)), { id: initialApp, secrets: [oldSeed] });
  const f = fixtureHost();
  assert.equal(f.resolve().sources[0]?.id, "qobuz");
  Object.assign(f.options, { seed: newSeed, rejectSeed: true });
  assert.equal(f.resolve().sources[0]?.id, "qobuz");
  assert.equal(f.bundleLoads(), 2);
  Object.assign(f.options, { app: refreshedApp, rejectApp: true });
  assert.equal(f.resolve().sources[0]?.id, "qobuz");
  assert.equal(f.bundleLoads(), 3);
  assert.ok([...f.kv.values()].every((v) => !/fixture-owner-token|test-signing-material/.test(v)));
});

test("tests the token directly and signals rejected tokens while playback falls back", () => {
  const f = fixtureHost();
  f.secrets.set("qobuzEmail", "fixture@example.invalid");
  f.secrets.set("qobuzPassword", "fixture-password");
  f.settings["integration.qobuz-token.enabled"] = false;
  assert.equal((f.handle({ method: "POST", path: setupPath }).body as { ok: boolean }).ok, true);
  assert.equal(f.calls.some(({ url }) => url.includes("/user/login")), false);
  f.options.rejectToken = true;
  assert.deepEqual(f.resolve().sources, []);
  assert.deepEqual(JSON.parse(f.kv.get("integration.qobuz.status")!), { health: "error" });
  assert.deepEqual(f.handle({ method: "POST", path: setupPath }).body, { ok: false, message: "Qobuz didn't accept this sign-in. Copy a fresh token and try again." });
  f.options.rejectToken = false;
  assert.equal(f.resolve().sources[0]?.id, "qobuz");
  assert.deepEqual(JSON.parse(f.kv.get("integration.qobuz.status")!), { health: "ok" });
});

test("caches the derived session as a TTL secret and renews it after rejection or password changes", () => {
  const f = fixtureHost();
  f.secrets.delete("qobuzToken");
  f.secrets.set("qobuzEmail", "fixture@example.invalid");
  f.secrets.set("qobuzPassword", "tést password");
  assert.deepEqual(f.handle({ method: "POST", path: setupPath }).body, { ok: true, message: "Connected to Qobuz" });
  assert.equal(f.resolve().sources[0]?.id, "qobuz");
  const logins = () => f.calls.filter(({ url }) => url.endsWith("/user/login")).length;
  assert.equal(logins(), 1);
  f.options.rejectDerivedToken = true;
  assert.equal(f.resolve().sources[0]?.id, "qobuz");
  assert.equal(logins(), 2);
  f.secrets.set("qobuzPassword", "changed");
  assert.equal(f.resolve().sources[0]?.id, "qobuz");
  assert.equal(logins(), 3);
  assert.ok(f.secrets.get("qobuzSession")?.includes("fixture-new-session"));
  assert.ok([...f.kv.values()].every((v) => !/fixture-(?:new-)?session|example.invalid|password/.test(v)));
});

test("the unified connection test explains missing credentials and works with playback turned off", () => {
  const f = fixtureHost();
  f.secrets.delete("qobuzToken");
  f.secrets.set("qobuzEmail", "fixture@example.invalid");
  const request = { method: "POST", path: setupPath };
  assert.deepEqual(f.handle(request).body, {
    ok: false, message: "Enter a Qobuz sign-in token or your email and password.",
  });
  assert.equal(f.calls.length, 0);
  f.settings["integration.qobuz.enabled"] = false;
  f.secrets.set("qobuzToken", "fixture-owner-token");
  assert.deepEqual(f.resolve().sources, []);
  assert.equal(f.calls.some(({ url }) => new URL(url).hostname.endsWith(".qobuz.com")), false);
  assert.deepEqual(f.handle(request).body, { ok: true, message: "Connected to Qobuz" });
});
