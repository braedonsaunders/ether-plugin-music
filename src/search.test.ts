import test from "node:test";
import assert from "node:assert/strict";
import type { HostEnv, HttpFetchRequest, HttpFetchResponse } from "./types.ts";
import { MusicCatalog } from "./catalog.ts";
import { KVCache, readSettings } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";

const timeoutFault = () => new Error('__ETHER_FAULT__{"code":"timeout","message":"host call timed out"}');

/** A Deezer that answers after latencyMs, as one far from the server does. */
function slowDeezer(latencyMs: number): { env: HostEnv; timeouts: number[] } {
  const kv = new Map<string, string>();
  const timeouts: number[] = [];
  let now = 1_760_000_000_000;
  const fetch = (req: HttpFetchRequest): HttpFetchResponse => {
    const limit = req.timeoutMs ?? 30_000;
    if (req.url.includes("/search/")) timeouts.push(limit);
    if (limit < latencyMs) {
      now += limit;
      throw timeoutFault();
    }
    now += latencyMs;
    if (req.url.includes("/search/artist")) {
      return { status: 200, body: JSON.stringify({ data: [{ id: 1, name: "Aurora Fields", nb_fan: 900_000, nb_album: 40, picture_xl: "https://cdn.test/aurora-fields.jpg" }] }) };
    }
    if (req.url.includes("/search/")) return { status: 200, body: JSON.stringify({ data: [] }) };
    if (req.url.includes("/artist/1/albums")) return { status: 200, body: JSON.stringify({ data: [] }) };
    if (/\/artist\/1(\?|$)/.test(req.url)) {
      return { status: 200, body: JSON.stringify({ id: 1, name: "Aurora Fields", nb_fan: 900_000, nb_album: 40 }) };
    }
    return { status: 404, body: "" };
  };
  const env: HostEnv = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k) => kv.get(k) ?? null,
      put: (k, v) => void kv.set(k, v),
      delete: (k) => void kv.delete(k),
      list: (prefix = "") => [...kv.keys()].filter((k) => k.startsWith(prefix)),
    },
    http: { fetch },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({ candidates: [] }) },
  };
  return { env, timeouts };
}

test("search finds an artist when Deezer takes about a second to answer", () => {
  const { env, timeouts } = slowDeezer(1000);
  const cache = new KVCache(env);
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), readSettings(env));
  const page = catalog.search("aurora fields");
  assert.ok(page.items.some((it) => it.level === "artist" && it.title === "Aurora Fields"), "artist found");
  assert.ok(timeouts[0] >= 1500, `first Deezer search waits ${timeouts[0]} ms`);
});

test("the background sync leaves Deezer requests free for searches", () => {
  const { env } = slowDeezer(10);
  const cache = new KVCache(env);
  const sync = new DeezerClient(env, cache, true);
  const viewer = new DeezerClient(env, cache, false);
  // The sync takes slots until it reaches its share of the 5-second window...
  let syncRequests = 0;
  for (let i = 0; i < 60; i++) {
    try {
      sync.searchArtists(`sync ${i}`, 1, 1500);
      syncRequests++;
    } catch {
      break; // RateLimitError: the sync waits for the window
    }
  }
  assert.equal(syncRequests, 40);
  // ...and a search made at the same moment still reaches Deezer.
  assert.equal(viewer.searchArtists("aurora fields", 1, 1500)[0]?.name, "Aurora Fields");
});

test("later search requests fit the remaining budget after slow primary lookups", () => {
  const { env } = slowDeezer(1450);
  const fetch = env.http.fetch;
  const start = env.now();
  const overBudget: string[] = [];
  env.http.fetch = (req) => {
    if ((req.timeoutMs ?? Infinity) > start + 4000 - env.now()) overBudget.push(req.url);
    return fetch(req);
  };
  const cache = new KVCache(env);
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), readSettings(env));
  assert.ok(catalog.search("aurora fields").items.some((it) => it.title === "Aurora Fields"));
  assert.deepEqual(overBudget, []);
});
