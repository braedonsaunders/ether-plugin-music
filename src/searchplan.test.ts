import test from "node:test";
import assert from "node:assert/strict";
import type { CanonicalAlbum, HostEnv, KindItem, SourceQuery } from "./types.ts";
import { DEFAULT_CATEGORIES, KVCache } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { MusicCatalog } from "./catalog.ts";
import { AlbumResolver, preScoreAlbumCandidate } from "./resolver.ts";

const settings = {
  qualityPreference: "flac_preferred" as const,
  newznabCategories: "3000,3010,3040",
  videoQualityPreference: "uhd_preferred" as const,
  concertNewznabCategories: "2000,2040,2045,3020,5000",
  curatedSize: "standard" as const,
  enrichMusicBrainz: false,
};

function albumOf(artistName: string, title: string, year: number): CanonicalAlbum {
  return {
    id: "al-9001",
    deezerAlbumId: 9001,
    artistId: "ar-91",
    deezerArtistId: 91,
    artistName,
    title,
    releaseDate: `${year}-01-01`,
    year,
    releaseType: "album",
    genres: [],
    label: "",
    fans: 1000,
    durationSec: 1800,
    trackCount: 1,
    discCount: 1,
    coverXL: "",
    coverBig: "",
    curation: [],
    tracks: [{ id: "tr-90011", deezerTrackId: 90011, title: "Opening", disc: 1, trackNumber: 1, durationSec: 200, explicit: false, artistName }],
  };
}

function trackOf(album: CanonicalAlbum): KindItem {
  const tr = album.tracks[0];
  return {
    id: tr.id,
    level: "track",
    parentId: album.id,
    index: 1,
    title: tr.title,
    playable: true,
    year: album.year,
    hints: { albumId: album.id, deezerAlbumId: album.deezerAlbumId, artistName: album.artistName, albumTitle: album.title, year: album.year, releaseType: album.releaseType, disc: 1, trackNumber: 1, durationSec: tr.durationSec },
  };
}

/** The indexer queries a resolve of the album's first track sends, when every indexer finds nothing. */
function queriesFor(album: CanonicalAlbum): string[] {
  return indexerRequestsFor(album).map((q) => q.query || "");
}

function indexerRequestsFor(album: CanonicalAlbum, newznabCategories = settings.newznabCategories): SourceQuery[] {
  const configured = { ...settings, newznabCategories };
  const kv = new Map<string, string>();
  const queries: SourceQuery[] = [];
  const env: HostEnv = {
    now: () => 1_760_000_000_000,
    log: () => {},
    kv: {
      get: (k) => kv.get(k) ?? null,
      put: (k, v) => void kv.set(k, v),
      delete: (k) => void kv.delete(k),
      list: (prefix = "") => [...kv.keys()].filter((k) => k.startsWith(prefix)),
    },
    http: { fetch: () => ({ status: 404, body: "" }) },
    settings: { get: () => ({}) },
    sources: {
      resolve: (q) => {
        if (q.kind === "indexer_search") queries.push(q);
        return { candidates: [] };
      },
    },
  };
  const cache = new KVCache(env);
  cache.set(`album_v2:${album.id}`, album, 60_000);
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), configured);
  new AlbumResolver(env, cache, catalog, configured).resolve({ item: trackOf(album) });
  return queries;
}

test("a title whose subtitle is made of symbols is searched by its plain title first", () => {
  const queries = queriesFor(albumOf("TWICE", "Formula of Love: O+T=<3", 2021));
  assert.deepEqual(queries.slice(0, 2), ["TWICE Formula of Love", "TWICE Formula of Love O T 3"]);
});

test("a title with a subtitle is also searched without it", () => {
  const queries = queriesFor(albumOf("Daft Punk", "TRON: Legacy", 2010));
  assert.equal(queries[0], "Daft Punk TRON Legacy");
  assert.ok(queries.includes("Daft Punk TRON"), queries.join(" | "));
});

test("a title without a subtitle searches as before", () => {
  assert.deepEqual(queriesFor(albumOf("Daft Punk", "Discovery", 2001)), ["Daft Punk Discovery"]);
});

test("a Various Artists album is searched and matched by its title", () => {
  const album = albumOf("Various Artists", "Guardians of the Galaxy: Awesome Mix Vol. 1", 2014);
  const queries = queriesFor(album);
  assert.equal(queries[0], "Guardians of the Galaxy Awesome Mix Vol 1");
  assert.ok(queries.every((q) => !/various/i.test(q)), queries.join(" | "));

  const candidate = (title: string) => ({ title, cached: true, infoHash: "abc", size: 300_000_000 });
  assert.equal(preScoreAlbumCandidate(candidate("VA - Guardians of the Galaxy Awesome Mix Vol. 1 (2014) [FLAC]"), album, "flac_preferred").accepted, true);
  assert.equal(preScoreAlbumCandidate(candidate("Guardians.of.the.Galaxy.Awesome.Mix.Vol.1-OST-WEB-FLAC-2014"), album, "flac_preferred").accepted, true);
  assert.equal(preScoreAlbumCandidate(candidate("VA - Now Thats What I Call Music 88 (2014) [FLAC]"), album, "flac_preferred").accepted, false);
});

test("a release omitting a long subtitle reaches file verification", () => {
  const album = albumOf("Daft Punk", "TRON: Legacy Original Motion Picture Soundtrack", 2010);
  const release = (title: string) => ({ title, cached: true, infoHash: "abc", size: 300_000_000 });
  assert.equal(preScoreAlbumCandidate(release("Daft Punk - TRON (2010) [FLAC]"), album, "flac_preferred").accepted, true);
  assert.equal(preScoreAlbumCandidate(release("Daft Punk - TRONIC (2010) [FLAC]"), album, "flac_preferred").accepted, false);
});

test("Various Artists title checks distinguish non-Latin albums", () => {
  const album = albumOf("Various Artists", "交響曲", 2010);
  assert.equal(preScoreAlbumCandidate({ title: "VA - 別世界 [FLAC]", cached: true }, album, "flac_preferred").accepted, false);
});

test("the wider category list uses the same search calls and request limits", () => {
  const album = albumOf("TWICE", "Formula of Love: O+T=<3", 2021);
  const old = indexerRequestsFor(album);
  const expanded = indexerRequestsFor(album, DEFAULT_CATEGORIES);
  assert.ok(old.length > 0);
  assert.deepEqual(expanded, old.map((request) => ({
    ...request,
    category: "3000,3010,3040,3050,3060",
  })));
});
