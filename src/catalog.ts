import type {
  CanonicalAlbum,
  CanonicalTrack,
  HostEnv,
  KindArtRef,
  KindBrowseRequest,
  KindChangePage,
  KindExpandRequest,
  KindExpandResponse,
  KindItem,
  KindPage,
  PluginSettings,
  ReleaseType,
  ImportTrack,
} from "./types.ts";
import { KVCache, HOUR_MS, DAY_MS, rethrowHostFault } from "./kv.ts";
import {
  DeezerClient,
  RateLimitError,
  type DeezerAlbumDetail,
  type DeezerAlbumSummary,
  type DeezerArtist,
  type DeezerTrack,
} from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { GENRE_CHARTS, GENRE_TO_DEEZER_ID, ICONIC_ARTISTS, DECADE_QUERIES } from "./curated.ts";
import {
  CURATED_CONCERTS,
  buildConcertItem,
  getCuratedConcertArtistSeeds,
  getCuratedConcertById,
  getCuratedConcertsForArtist,
  searchCuratedConcerts,
  searchLiveConcerts,
  type CuratedConcert,
} from "./concerts.ts";
import {
  canonicalizeGenre,
  classifyReleaseType,
  computeAlbumOrderIndex,
  decadeOfYear,
  extractFeaturedFromTitle,
  formatCount,
  formatDuration,
  isDerivativeAlbumEdition,
  isReissueEdition,
  isRemixOrBSideEdition,
  isTributeOrNoveltyRelease,
  normalizeText,
  parseReleaseDate,
  popularityToRating,
  stripEditionSuffix,
  stripFeaturing,
  textSimilarity,
} from "./normalize.ts";

interface ArtistSeedEntry {
  deezerId: number;
  name: string;
  pictureXL: string;
  pictureBig: string;
  fans: number;
  nbAlbum: number;
  genres: string[];
  curation: string[];
  chartAlbumIds: number[];
  newReleaseAlbumIds: number[];
  classic: boolean;
  hasConcert?: boolean;
  era: string;
  chartBonus: number;
  latestReleaseSec: number;
  latestYear: number;
}

interface CuratedSeedPlan {
  builtAt: number;
  bucket: string;
  artists: ArtistSeedEntry[];
}

export function artistExternalId(deezerId: number): string {
  return `ar-${deezerId}`;
}

export function albumExternalId(deezerId: number): string {
  return `al-${deezerId}`;
}

export function trackExternalId(deezerId: number): string {
  return `tr-${deezerId}`;
}

/** What a search query names exactly: a Deezer page link or one of this plugin's item ids. */
export interface MusicReference {
  level: "artist" | "album" | "track" | "playlist" | "concert";
  /** The plugin's external id for it (ar-, al-, tr-, pl-, co-). */
  id: string;
  /** True for a page link, which is never worth a free-text search as typed. */
  isLink: boolean;
}

const DEEZER_LINK =
  /^(?:https?:\/\/)?(?:www\.|api\.)?deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(artist|album|track|playlist)\/(\d{1,15})(?:[/?#]\S*)?$/i;
const OWN_ID = /^(ar|al|tr|pl)-(\d{1,15})$/;
const OWN_CONCERT_ID = /^co-[a-z0-9][a-z0-9-]{2,120}$/;
const LEVEL_PREFIX: Record<string, MusicReference["level"]> = {
  ar: "artist",
  al: "album",
  tr: "track",
  pl: "playlist",
};
const PREFIX_OF_LEVEL: Record<string, string> = { artist: "ar", album: "al", track: "tr", playlist: "pl" };

/**
 * Recognises a Deezer artist, album, track or playlist link (with or without a locale such
 * as /en/ or /fr-fr/, or the api.deezer.com form) and the plugin's own ar-/al-/tr-/pl-/co- ids.
 * deezer.page.link short links are not resolved: that needs a network permission Music lacks.
 */
export function parseMusicReference(query: string): MusicReference | null {
  const q = String(query || "").trim().replace(/^<|>$/g, "");
  if (!q || q.length > 300) return null;
  const link = DEEZER_LINK.exec(q);
  if (link) {
    const level = link[1].toLowerCase() as MusicReference["level"];
    const n = Number(link[2]);
    if (!Number.isSafeInteger(n) || n <= 0) return null;
    return { level, id: `${PREFIX_OF_LEVEL[level]}-${n}`, isLink: true };
  }
  const own = OWN_ID.exec(q);
  if (own) {
    const n = Number(own[2]);
    if (!Number.isSafeInteger(n) || n <= 0) return null;
    return { level: LEVEL_PREFIX[own[1]], id: `${own[1]}-${n}`, isLink: false };
  }
  if (OWN_CONCERT_ID.test(q)) return { level: "concert", id: q, isLink: false };
  return null;
}

/**
 * A search query that identifies music some other way than a Deezer id: an ISRC, a UPC/EAN
 * barcode, a MusicBrainz link, or a page link whose path carries the names (Last.fm,
 * Apple Music, Bandcamp, Discogs). Music resolves each to Deezer.
 */
export type MusicLookup =
  | { by: "isrc"; code: string; isLink: boolean }
  | { by: "upc"; code: string; isLink: boolean }
  | { by: "mbid"; entity: "artist" | "release-group" | "release" | "recording"; mbid: string; isLink: boolean }
  | { by: "names"; artist: string; album?: string; track?: string; isLink: boolean }
  | { by: "text"; text: string; isLink: true };

const ISRC_RE = /^[A-Z]{2}[A-Z0-9]{3}\d{2}\d{5}$/;
const MBID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

/** GTIN check digit (UPC-A, EAN-13, GTIN-14). */
export function isValidGtin(code: string): boolean {
  if (!/^\d{12,14}$/.test(code)) return false;
  let sum = 0;
  for (let i = code.length - 2, w = 3; i >= 0; i--, w = w === 3 ? 1 : 3) sum += (code.charCodeAt(i) - 48) * w;
  return (10 - (sum % 10)) % 10 === code.charCodeAt(code.length - 1) - 48;
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Words from a URL path segment ("Daft+Punk", "abbey-road-remastered"). */
function pathWords(seg: string | undefined, dashes = true): string {
  if (!seg) return "";
  let s = decodeSafe(seg.replace(/\+/g, " "));
  if (dashes) s = s.replace(/[-_]+/g, " ");
  return s.replace(/\s+/g, " ").trim();
}

export function parseMusicLookup(query: string): MusicLookup | null {
  const q = String(query || "").trim().replace(/^<|>$/g, "");
  if (!q || q.length > 400) return null;

  const pref = /^(isrc|upc|ean|barcode)\s*:\s*(\S+)$/i.exec(q);
  if (pref) {
    const kind = pref[1].toLowerCase();
    const value = pref[2].replace(/-/g, "").toUpperCase();
    if (kind === "isrc") return ISRC_RE.test(value) ? { by: "isrc", code: value, isLink: false } : null;
    return /^\d{12,14}$/.test(value) ? { by: "upc", code: value, isLink: false } : null;
  }
  const compact = q.replace(/-/g, "").toUpperCase();
  if (ISRC_RE.test(compact) && /^[A-Z]{2}-?[A-Z0-9]{3}-?\d{2}-?\d{5}$/i.test(q)) {
    return { by: "isrc", code: compact, isLink: false };
  }
  if (/^\d{12,14}$/.test(q) && isValidGtin(q)) return { by: "upc", code: q, isLink: false };

  const link = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(\/[^?#\s]*)?(?:\?([^#\s]*))?(?:#\S*)?$/i.exec(q);
  if (!link || !(link[2] || /^https?:\/\//i.test(q))) return null;
  const host = link[1].toLowerCase().replace(/^(?:www|m|beta)\./, "");
  const segs = (link[2] || "/").split("/").filter(Boolean);

  if (host === "musicbrainz.org") {
    const entity = (segs[0] || "").toLowerCase();
    const mbid = MBID_RE.exec((segs[1] || "").toLowerCase())?.[0];
    if (mbid && (entity === "artist" || entity === "release-group" || entity === "release" || entity === "recording")) {
      return { by: "mbid", entity, mbid, isLink: true };
    }
    return null;
  }

  // Last.fm keeps the names in the path: /music/<artist>[/<album>|/_/<track>].
  if (host === "last.fm" || /^last\.fm$|^lastfm\.[a-z.]+$/.test(host)) {
    const at = segs.findIndex((x) => x.toLowerCase() === "music");
    if (at < 0 || !segs[at + 1]) return null;
    const artist = pathWords(segs[at + 1], false);
    const second = segs[at + 2];
    if (!artist || artist.startsWith("+")) return null;
    if (second === "_" && segs[at + 3]) return { by: "names", artist, track: pathWords(segs[at + 3], false), isLink: true };
    if (second && !second.startsWith("+")) return { by: "names", artist, album: pathWords(second, false), isLink: true };
    return { by: "names", artist, isLink: true };
  }

  // Apple Music, Bandcamp and Discogs carry slugs only (no artist for an album or song):
  // their words are searched as text.
  if (host === "music.apple.com" || host === "itunes.apple.com") {
    const at = segs.findIndex((x) => /^(album|artist|song|music-video)$/i.test(x));
    const words = at >= 0 ? pathWords(segs[at + 1]) : "";
    return words.length >= 2 && !/^\d+$/.test(words) ? { by: "text", text: words, isLink: true } : null;
  }
  if (host.endsWith(".bandcamp.com")) {
    const at = segs.findIndex((x) => x === "album" || x === "track");
    const words = at >= 0 ? pathWords(segs[at + 1]) : "";
    return words.length >= 2 ? { by: "text", text: words, isLink: true } : null;
  }
  if (host === "discogs.com") {
    const at = segs.findIndex((x) => /^(artist|master|release)$/i.test(x));
    const m = at >= 0 ? /^\d+-(.+)$/.exec(segs[at + 1] || "") : null;
    const words = m ? pathWords(m[1]) : "";
    if (!words) return null;
    return segs[at].toLowerCase() === "artist"
      ? { by: "names", artist: words, isLink: true }
      : { by: "text", text: words, isLink: true };
  }
  return null;
}

export function parseNumericId(extId: string, prefix: string): number {
  if (!extId.startsWith(prefix)) return 0;
  const n = Number(extId.slice(prefix.length));
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function sizeCaps(size: PluginSettings["curatedSize"]): {
  artistLimit: number;
  albumsPerArtist: number;
  genreChartCount: number;
  chartArtistLimit: number;
} {
  switch (size) {
    case "compact":
      return { artistLimit: 76, albumsPerArtist: 2, genreChartCount: 7, chartArtistLimit: 15 };
    case "large":
      return { artistLimit: 140, albumsPerArtist: 5, genreChartCount: GENRE_CHARTS.length, chartArtistLimit: 32 };
    case "standard":
    default:
      return { artistLimit: 105, albumsPerArtist: 3, genreChartCount: 8, chartArtistLimit: 20 };
  }
}

function cleanArtUrl(url?: string): string {
  const s = String(url || "").trim();
  if (!s) return "";
  // Filter Deezer blank avatar/cover placeholders (double-slash hash or MD5 of empty string).
  if (/\/images\/(?:artist|cover)\/\//.test(s)) return "";
  if (s.includes("d41d8cd98f00b204e9800998ecf8427e")) return "";
  return s;
}

function albumCovers(album: DeezerAlbumSummary): [string, string] {
  // The API image redirect can serve stock artwork even when an album has no cover.
  const directCover = /\/album\/\d+\/image(?:[/?#]|$)/i.test(album.cover || "") ? "" : cleanArtUrl(album.cover);
  const thumb = cleanArtUrl(album.cover_big) || cleanArtUrl(album.cover_medium) ||
    cleanArtUrl(album.cover_small) || directCover;
  return [cleanArtUrl(album.cover_xl) || thumb, thumb];
}

function makeArt(xl?: string, big?: string): KindArtRef[] {
  const art: KindArtRef[] = [];
  const cxl = cleanArtUrl(xl);
  const cbig = cleanArtUrl(big);
  const main = cxl || cbig || "";
  const thumb = cbig || cxl || "";
  if (main) {
    art.push({ role: "poster", url: main, width: 1000, height: 1000 });
    art.push({ role: "backdrop", url: main, width: 1000, height: 1000 });
  }
  if (thumb) {
    art.push({ role: "thumb", url: thumb, width: 500, height: 500 });
  }
  return art;
}

function uniqueStrings(list: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of list) {
    const clean = String(s || "").trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export const BACKFILL_QUEUE_KEY = "backfill:queue:v1";
export const BACKFILL_TRIED_KEY = "backfill:tried:v1";
export const MAX_BACKFILL_QUEUE = 200;
export const ARTIST_ART_KEY = "artist_art_v1:";
/** Editorial playlists the library offers, and how many of each one's songs. */
/** A track's recording identity: the same song on every release that carries it. */
export function recordingOf(isrc?: string): string | undefined {
  const code = (isrc || "").trim().toUpperCase().replace(/-/g, "");
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(code) ? `isrc:${code}` : undefined;
}

export const PLAYLIST_PICKS = 10;
/** At most this many tracks are read from one imported link. */
const IMPORT_MAX_TRACKS = 500;
/** One /identify call stops starting new lookups after this long (its deadline is 10 s). */
const IDENTIFY_BUDGET_MS = 6500;

/** A Deezer track as an imported playlist entry. */
function importTrackOf(t: DeezerTrack): ImportTrack {
  return {
    title: t.title || "",
    artist: t.artist?.name || "",
    album: t.album?.title || undefined,
    isrc: t.isrc || undefined,
    durationSec: t.duration || undefined,
  };
}
export const PLAYLIST_MEMBERS = 50;
const PLAYLISTS_BUCKET_KEY = "playlists_bucket";
export const MAX_BACKFILL_TRIED = 400;
/**
 * Live search. Ether waits about 2 s for an answer, keeps the search running in the background
 * and answers the same query from it for 10 minutes, so time spent past 2 s is not wasted. A Deezer
 * request cut off early returns nothing at all, though, so each request gets time to answer
 * (Deezer is often 0.5-1 s away from servers outside Europe) before the later steps start.
 */
const SEARCH_REQUEST_TIMEOUT_MS = 1500;
/** No new artist or album lookup starts after this. */
const SEARCH_LOOKUP_UNTIL_MS = 2600;
/** No new album or artist details start after this. */
const SEARCH_HYDRATE_UNTIL_MS = 3000;
/** The whole search aims to finish by this. */
const SEARCH_TOTAL_MS = 4000;
const BACKFILL_RETRY_MS = 3 * DAY_MS;
const BACKFILL_QUEUE_TTL_MS = 14 * DAY_MS;

export interface StubBackfillEntry {
  /** artistArt: a curated artist stored without a portrait; one Deezer read fetches it. */
  kind: "artist" | "album" | "artistArt";
  id: string;
  queuedAt: number;
}

function pruneAndCapTried(raw: unknown, nowMs: number): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object") return out;
  const entries: Array<[string, number]> = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const ts = Number(v);
    if (Number.isFinite(ts) && ts > 0 && nowMs - ts < BACKFILL_RETRY_MS) {
      entries.push([k, ts]);
    }
  }
  if (entries.length > MAX_BACKFILL_TRIED) {
    // Keep the most recently tried entries and evict the oldest to bound KV size.
    entries.sort((a, b) => b[1] - a[1]);
    entries.length = MAX_BACKFILL_TRIED;
  }
  for (const [k, ts] of entries) {
    out[k] = ts;
  }
  return out;
}

const DEEZER_GENRE_ID_TO_NAME: Record<number, string> = {};
for (const [name, id] of Object.entries(GENRE_TO_DEEZER_ID)) {
  DEEZER_GENRE_ID_TO_NAME[id] = name;
}

const RELEASE_TYPE_LABEL: Record<ReleaseType, string> = {
  album: "Album",
  ep: "EP",
  live: "Live album",
  compilation: "Compilation",
  single: "Single",
};

function discographyBaseKey(title: string): string {
  // Normalize title while stripping edition suffixes ("Expanded Edition", "Remastered", "(Live)")
  // so duplicate editions collapse cleanly while distinct Live Trax volumes remain distinct.
  const stripped = stripEditionSuffix(title).replace(/\s*\(\s*live\s*\)\s*$/i, "").trim();
  return normalizeText(stripped) || normalizeText(title);
}

/**
 * Deduplicate an artist's full Deezer discography while preserving ALL genuine studio albums,
 * EPs, live albums, compilations, and non-duplicate singles.
 */
export function deduplicateDiscographyAlbums(
  raw: DeezerAlbumSummary[],
  artistName: string,
  priorKeys?: Set<string>
): DeezerAlbumSummary[] {
  interface RankedSummary {
    album: DeezerAlbumSummary;
    baseKey: string;
    isAlbumLike: boolean;
    isStandard: boolean;
    fans: number;
  }

  const byKey = new Map<string, RankedSummary>();
  const order: string[] = [];

  for (const al of raw) {
    if (!al || !al.id || !al.title) continue;
    if (isTributeOrNoveltyRelease(artistName, al.title)) continue;
    if (isDerivativeAlbumEdition(al.title)) continue;

    const rt = classifyReleaseType(al.record_type, al.title);
    const baseKey = discographyBaseKey(al.title);
    if (!baseKey) continue;
    if (priorKeys && priorKeys.has(baseKey)) continue;

    const cand: RankedSummary = {
      album: al,
      baseKey,
      isAlbumLike: rt !== "single",
      isStandard: !isReissueEdition(al.title),
      fans: al.fans || 0,
    };

    const existing = byKey.get(baseKey);
    if (!existing) {
      byKey.set(baseKey, cand);
      order.push(baseKey);
      continue;
    }

    // 1. Album/EP/Live/Compilation always beats a same-title Single.
    if (cand.isAlbumLike !== existing.isAlbumLike) {
      if (cand.isAlbumLike) byKey.set(baseKey, cand);
      continue;
    }
    // 2. Standard original edition beats a reissue/expanded/deluxe edition unless the reissue
    //    overwhelmingly dominates a near-zero-fan entry.
    if (cand.isStandard !== existing.isStandard) {
      if (cand.isStandard) {
        if (!(existing.fans > cand.fans * 10 && cand.fans < 50)) {
          byKey.set(baseKey, cand);
        }
      } else if (cand.fans > existing.fans * 10 && existing.fans < 50) {
        byKey.set(baseKey, cand);
      }
      continue;
    }
    // 3. Same tier: keep the higher-fan edition.
    if (cand.fans > existing.fans) {
      byKey.set(baseKey, cand);
    }
  }

  return order.map((k) => byKey.get(k)!.album);
}

export class MusicCatalog {
  private env: HostEnv;
  private cache: KVCache;
  private dz: DeezerClient;
  private mb: MusicBrainzClient;
  private settings: PluginSettings;
  private seedPeekOnly = false;

  constructor(env: HostEnv, cache: KVCache, dz: DeezerClient, mb: MusicBrainzClient, settings: PluginSettings) {
    this.env = env;
    this.cache = cache;
    this.dz = dz;
    this.mb = mb;
    this.settings = settings;
  }

  private currentBucket(): string {
    // 6-hour change bucket matching sync.refresh: "6h"
    // v6: container expand on open (artist/album) + drop upstream nb_album childCount on artists.
    const sixHours = Math.floor(this.env.now() / (6 * HOUR_MS));
    return `v7-recent-${sixHours}`;
  }

  private isRecentRelease(date: string | undefined): boolean {
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const { unixSec } = parseReleaseDate(date);
    if (!unixSec || new Date(unixSec * 1000).toISOString().slice(0, 10) !== date) return false;

    // Compare calendar dates in the server's timezone. The catalog timestamp is UTC.
    const now = new Date(this.env.now());
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const age = today - unixSec * 1000;
    return age >= 0 && age <= 365 * DAY_MS;
  }

  /**
   * Build (or read cached) curated seed plan across global charts, genre charts,
   * editorial picks, iconic classics, and curated video concert artists.
   */
  private seedKey(): string {
    return `curated:v4:seed:${this.settings.curatedSize}`;
  }

  getCuratedSeed(forceRefresh = false): CuratedSeedPlan {
    const key = this.seedKey();
    if (!forceRefresh) {
      const cached = this.cache.get<CuratedSeedPlan>(key);
      if (cached && cached.artists.length > 0) return cached;
    }

    const caps = sizeCaps(this.settings.curatedSize);
    const byId = new Map<number, ArtistSeedEntry>();

    const upsertArtist = (
      id: number,
      name: string,
      opts: Partial<ArtistSeedEntry> & {
        addGenres?: string[];
        addCuration?: string[];
        addChartAlbumId?: number;
        addNewReleaseAlbumId?: number;
      } = {}
    ) => {
      if (!id || !name) return;
      let entry = byId.get(id);
      if (!entry) {
        entry = {
          deezerId: id,
          name,
          pictureXL: opts.pictureXL || "",
          pictureBig: opts.pictureBig || "",
          fans: opts.fans || 0,
          nbAlbum: opts.nbAlbum || 0,
          genres: [],
          curation: [],
          chartAlbumIds: [],
          newReleaseAlbumIds: [],
          classic: Boolean(opts.classic),
          era: opts.era || "2020s",
          chartBonus: opts.chartBonus || 0,
          latestReleaseSec: opts.latestReleaseSec || 0,
          latestYear: opts.latestYear || 0,
        };
        byId.set(id, entry);
      }
      if (opts.pictureXL && !entry.pictureXL) entry.pictureXL = opts.pictureXL;
      if (opts.pictureBig && !entry.pictureBig) entry.pictureBig = opts.pictureBig;
      if ((opts.fans || 0) > entry.fans) entry.fans = opts.fans!;
      if ((opts.nbAlbum || 0) > entry.nbAlbum) entry.nbAlbum = opts.nbAlbum!;
      if (opts.classic) entry.classic = true;
      if (opts.hasConcert) entry.hasConcert = true;
      if (opts.era && entry.era === "2020s") entry.era = opts.era;
      if ((opts.chartBonus || 0) > entry.chartBonus) entry.chartBonus = opts.chartBonus!;
      if ((opts.latestReleaseSec || 0) > entry.latestReleaseSec) {
        entry.latestReleaseSec = opts.latestReleaseSec!;
        if (opts.latestYear) entry.latestYear = opts.latestYear;
      }
      if (opts.addGenres) {
        entry.genres = uniqueStrings([...entry.genres, ...opts.addGenres]);
      }
      if (opts.addCuration) {
        entry.curation = uniqueStrings([...entry.curation, ...opts.addCuration]);
      }
      if (opts.addChartAlbumId && !entry.chartAlbumIds.includes(opts.addChartAlbumId)) {
        entry.chartAlbumIds.push(opts.addChartAlbumId);
      }
      if (opts.addNewReleaseAlbumId && !entry.newReleaseAlbumIds.includes(opts.addNewReleaseAlbumId)) {
        entry.newReleaseAlbumIds.push(opts.addNewReleaseAlbumId);
      }
    };

    // 1. Global trending artists
    const topArtists = this.dz.getGlobalChartArtists(caps.chartArtistLimit);
    for (let i = 0; i < topArtists.length; i++) {
      const a = topArtists[i];
      const bonus = Math.max(0.2, 0.85 - i * 0.025);
      upsertArtist(a.id, a.name, {
        pictureXL: a.picture_xl || "",
        pictureBig: a.picture_big || a.picture_medium || "",
        fans: a.nb_fan || 0,
        nbAlbum: a.nb_album || 0,
        addCuration: ["Trending", "Charting"],
        chartBonus: bonus,
      });
    }

    // 2. Global charting tracks -> extract artists & albums
    const globalTracks = this.dz.getGlobalChartTracks(20);
    for (let i = 0; i < globalTracks.length; i++) {
      const tr = globalTracks[i];
      if (!tr.artist?.id || !tr.artist?.name) continue;
      const bonus = Math.max(0.15, 0.75 - i * 0.03);
      upsertArtist(tr.artist.id, tr.artist.name, {
        addCuration: ["Charting", "Trending"],
        addChartAlbumId: tr.album?.id,
        addNewReleaseAlbumId: tr.album?.id,
        chartBonus: bonus,
      });
    }

    // 3. Per-genre charts so every core genre shelf has authentic charting artists & albums
    const genresToFetch = GENRE_CHARTS.slice(0, caps.genreChartCount);
    for (const gc of genresToFetch) {
      const tracks = this.dz.getGenreChartTracks(gc.deezerGenreId, 10);
      for (let i = 0; i < Math.min(tracks.length, 6); i++) {
        const tr = tracks[i];
        if (!tr.artist?.id || !tr.artist?.name) continue;
        upsertArtist(tr.artist.id, tr.artist.name, {
          addGenres: [gc.label],
          addCuration: i < 3 ? ["Charting"] : [],
          addChartAlbumId: tr.album?.id,
          chartBonus: Math.max(0.1, 0.55 - i * 0.06),
        });
      }
    }

    // 4. Editorial picks (fresh highlights)
    const editorial = this.dz.getEditorialSelection(0, 10);
    for (const al of editorial.slice(0, 6)) {
      if (!al.artist?.id || !al.artist?.name) continue;
      upsertArtist(al.artist.id, al.artist.name, {
        pictureXL: al.artist.picture_xl || "",
        pictureBig: al.artist.picture_big || "",
        addCuration: ["Charting"],
        addChartAlbumId: al.id,
        addNewReleaseAlbumId: al.id,
        chartBonus: 0.4,
      });
    }

    // 5. Iconic cross-era artists (ensures Classic Albums, Jazz, Electronic, Rock, Hip-Hop, Eras look great)
    for (const ic of ICONIC_ARTISTS) {
      upsertArtist(ic.deezerId, ic.name, {
        addGenres: ic.genres,
        addCuration: ic.classic ? ["Classic"] : [],
        classic: Boolean(ic.classic),
        era: ic.era,
        chartBonus: ic.classic ? 0.35 : 0.25,
      });
    }

    // 5b. Curated video concert artists so every concert in the Concerts tab has its parent Artist synced.
    for (const ca of getCuratedConcertArtistSeeds()) {
      upsertArtist(ca.deezerId, ca.name, {
        addGenres: ca.genres,
        addCuration: ca.classic ? ["Classic"] : [],
        classic: ca.classic,
        hasConcert: true,
        era: ca.era,
        chartBonus: 0.3,
      });
    }

    // Rank & pick a balanced set up to artistLimit, ensuring concert artists + iconic + trending are included.
    const all = Array.from(byId.values());
    // Fill missing portraits / fan counts for top candidates from Deezer /artist/{id}
    all.sort((a, b) => {
      const scoreA = (a.hasConcert ? 55 : 0) + (a.classic ? 40 : 0) + a.chartBonus * 100 + Math.log10(a.fans + 10) * 5;
      const scoreB = (b.hasConcert ? 55 : 0) + (b.classic ? 40 : 0) + b.chartBonus * 100 + Math.log10(b.fans + 10) * 5;
      return scoreB - scoreA;
    });

    const selected = all.slice(0, caps.artistLimit);
    for (const entry of selected) {
      if (entry.genres.length === 0) {
        entry.genres = ["Pop"];
      }
    }

    const plan: CuratedSeedPlan = {
      builtAt: this.env.now(),
      bucket: this.currentBucket(),
      artists: selected,
    };
    this.cache.set(key, plan, 6 * HOUR_MS);
    return plan;
  }

  private enrichArtistSeedEntry(entry: ArtistSeedEntry): ArtistSeedEntry {
    if (entry.pictureXL && entry.fans > 0) return entry;
    const full = this.dz.getArtist(entry.deezerId);
    if (!full) return entry;
    return {
      ...entry,
      name: full.name || entry.name,
      pictureXL: full.picture_xl || full.picture_big || entry.pictureXL,
      pictureBig: full.picture_big || full.picture_medium || entry.pictureBig,
      fans: full.nb_fan || entry.fans,
      nbAlbum: full.nb_album || entry.nbAlbum,
    };
  }

  /** An artist's portrait: the seed's, else one an earlier backfill found. */
  private artistArt(seed: ArtistSeedEntry): KindArtRef[] {
    const own = makeArt(seed.pictureXL, seed.pictureBig);
    if (own.length > 0) return own;
    const found = this.cache.get<{ xl: string; big: string }>(`${ARTIST_ART_KEY}${seed.deezerId}`);
    return found ? makeArt(found.xl, found.big) : own;
  }

  /**
   * Queue curated artists emitted without a portrait for a bounded backfill in changes():
   * one Deezer artist read each, remembered so later refreshes keep the art.
   */
  recordArtlessArtists(items: KindItem[]): void {
    const artless = items.filter((it) => it && it.level === "artist" && (!it.art || it.art.length === 0)).map((it) => it.id);
    if (artless.length === 0) return;
    const nowMs = this.env.now();
    const tried = pruneAndCapTried(this.cache.get<Record<string, number>>(BACKFILL_TRIED_KEY), nowMs);
    const existingRaw = this.cache.get<StubBackfillEntry[]>(BACKFILL_QUEUE_KEY);
    const queue: StubBackfillEntry[] = Array.isArray(existingRaw) ? existingRaw.filter((e) => e && typeof e.id === "string") : [];
    const queued = new Set(queue.filter((e) => e.kind === "artistArt").map((e) => e.id));
    let added = 0;
    for (const id of artless) {
      if (queued.has(id) || tried[`art:${id}`]) continue;
      queued.add(id);
      queue.push({ kind: "artistArt", id, queuedAt: nowMs });
      added++;
    }
    if (added === 0) return;
    const bounded = queue.length > MAX_BACKFILL_QUEUE ? queue.slice(queue.length - MAX_BACKFILL_QUEUE) : queue;
    this.cache.set(BACKFILL_QUEUE_KEY, bounded, BACKFILL_QUEUE_TTL_MS);
  }

  /**
   * Build a canonical artist KindItem.
   */
  buildArtistItem(seed: ArtistSeedEntry): KindItem {
    const id = artistExternalId(seed.deezerId);
    const genres = seed.genres.length > 0 ? seed.genres : ["Pop"];
    const rating = popularityToRating(seed.fans, seed.chartBonus);
    const parts: string[] = [];
    if (genres.length > 0) parts.push(genres.slice(0, 2).join(" / "));
    if (seed.fans > 0) parts.push(`${formatCount(seed.fans)} fans`);

    const released = seed.latestReleaseSec || Math.floor(this.env.now() / 1000) - (seed.classic ? 15 * 365 * 86400 : 120 * 86400);
    const year = seed.latestYear || (seed.era === "2020s" ? 2025 : Number(seed.era.slice(0, 4)) || 2024);

    const fields: Record<string, unknown> = {
      genres,
      decade: seed.era || decadeOfYear(year),
      curation: uniqueStrings(seed.curation),
      artistName: seed.name,
    };
    if (seed.fans > 0) {
      fields.popularity = seed.fans;
    }

    return {
      id,
      level: "artist",
      title: seed.name,
      summary: parts.join(" · ") || "Music artist",
      year,
      released,
      rating,
      art: this.artistArt(seed),
      fields,
      hints: {
        deezerArtistId: seed.deezerId,
        artistName: seed.name,
        chartAlbumIds: seed.chartAlbumIds.slice(0, 6),
        newReleaseAlbumIds: seed.newReleaseAlbumIds.slice(0, 4),
        classic: seed.classic,
      },
      etag: `ar5-${seed.deezerId}-${seed.fans}-${seed.curation.length}`,
    };
  }

  /**
   * Fetch and canonicalize an album (with full tracklist) from Deezer + optional MusicBrainz,
   * caching CanonicalAlbum in KV so Wave 2 (/browse tracks) and /resolve hit KV instantly.
   */
  /** Official releases carrying a recording (MusicBrainz, by ISRC). */
  recordingReleases(isrc: string) {
    return this.mb.lookupRecordingReleases(isrc);
  }

  deezerTrackIsrc(trackId: number): string | undefined {
    return this.dz.getTrack(trackId, 1500)?.isrc;
  }

  musicBrainzTrackIsrc(target: Parameters<MusicBrainzClient["lookupRecordingIsrc"]>[0]) {
    return this.mb.lookupRecordingIsrc(target);
  }

  loadCanonicalAlbum(
    deezerAlbumId: number,
    extra: {
      artistGenres?: string[];
      extraCuration?: string[];
      isClassicArtist?: boolean;
      allowMusicBrainz?: boolean;
      requireTrackDetails?: boolean;
      timeoutMs?: number;
      deadlineMs?: number;
    } = {}
  ): CanonicalAlbum | null {
    const albumId = albumExternalId(deezerAlbumId);
    const metaKey = `album_v2:${albumId}`;
    const existing = this.cache.get<CanonicalAlbum>(metaKey);
    const usableCachedAlbum = existing && existing.tracks.length > 0 &&
      (!extra.requireTrackDetails || existing.tracks.some((t) => Boolean(t.isrc))) ? existing : null;
    const needsShelfMetadata = existing && extra.allowMusicBrainz &&
      this.isRecentRelease(existing.sourceReleaseDate ?? existing.releaseDate) &&
      (existing.sourceReleaseDate === undefined ||
        (this.settings.enrichMusicBrainz && makeArt(existing.coverXL, existing.coverBig).length === 0));
    if (usableCachedAlbum && !needsShelfMetadata) {
      // Merge any newly discovered curation tags without refetching upstream.
      if (extra.extraCuration && extra.extraCuration.length > 0) {
        const merged = uniqueStrings([...usableCachedAlbum.curation, ...extra.extraCuration]);
        if (merged.length !== usableCachedAlbum.curation.length) {
          usableCachedAlbum.curation = merged;
          this.cache.set(metaKey, usableCachedAlbum, 7 * DAY_MS);
        }
      }
      return usableCachedAlbum;
    }

    const startMs = this.env.now();
    const requestTimeout = extra.timeoutMs && extra.timeoutMs > 0 ? extra.timeoutMs : 4000;
    const albumTimeout = Math.min(requestTimeout, (extra.deadlineMs ?? Infinity) - startMs);
    if (albumTimeout <= 0) return usableCachedAlbum;
    const detail = this.dz.getAlbum(deezerAlbumId, albumTimeout);
    if (!detail || !detail.title || !detail.artist?.id) return usableCachedAlbum;

    // Embedded tracks.data avoids a 2nd API call for standard albums (Deezer embeds up to 25);
    // fetch /album/{id}/tracks for larger/multi-disc albums or when exact disc/ISRC is requested.
    const embedded = detail.tracks?.data || [];
    const needTrackEndpoint =
      Boolean(extra.requireTrackDetails) ||
      embedded.length === 0 ||
      (detail.nb_tracks || 0) > 25 ||
      ((detail.nb_tracks || 0) > embedded.length);
    const elapsed = this.env.now() - startMs;
    const trackTimeout = Math.min(
      extra.timeoutMs && extra.timeoutMs > 0 ? Math.max(350, extra.timeoutMs - elapsed) : 4000,
      (extra.deadlineMs ?? Infinity) - this.env.now()
    );
    const detailedTracks = needTrackEndpoint && trackTimeout > 0 ? this.dz.getAlbumTracks(deezerAlbumId, 100, trackTimeout) : [];
    const rawTracks: DeezerTrack[] = detailedTracks.length > 0 ? detailedTracks : embedded;
    if (rawTracks.length === 0 || (extra.deadlineMs !== undefined && rawTracks.length < (detail.nb_tracks || 0))) {
      return usableCachedAlbum;
    }

    const artistId = artistExternalId(detail.artist.id);
    const artistName = detail.artist.name?.trim() || this.dz.getCachedArtist(detail.artist.id)?.name || "Unknown Artist";
    const sourceReleaseDate = detail.release_date || "";
    let releaseDate = sourceReleaseDate;
    let { year } = parseReleaseDate(releaseDate);

    // Optional non-blocking MusicBrainz enrichment (respects <= 1 req/s KV gate).
    let releaseGroupMbid: string | undefined;
    let mbPrimary: string | undefined;
    let mbSecondary: string[] | undefined;
    let [coverXL, coverBig] = albumCovers(detail);

    if (extra.allowMusicBrainz && this.settings.enrichMusicBrainz) {
      const mbInfo = this.mb.lookupReleaseGroup(artistName, detail.title);
      if (mbInfo) {
        releaseGroupMbid = mbInfo.releaseGroupMbid;
        mbPrimary = mbInfo.primaryType;
        mbSecondary = mbInfo.secondaryTypes;
        // Prefer MusicBrainz's original first-release-date when Deezer has a remaster reissue date.
        if (mbInfo.firstReleaseDate) {
          const mbParsed = parseReleaseDate(mbInfo.firstReleaseDate);
          if (mbParsed.year > 0 && (year === 0 || mbParsed.year < year)) {
            year = mbParsed.year;
            releaseDate = mbInfo.firstReleaseDate;
          }
        }
        if (!coverXL && !coverBig) {
          const caa = this.mb.getCoverArt(mbInfo.releaseGroupMbid);
          if (caa?.front1200) coverXL = caa.front1200;
          if (caa?.front500) coverBig = caa.front500;
        }
      }
    }

    const releaseType: ReleaseType = classifyReleaseType(
      detail.record_type,
      detail.title,
      mbPrimary,
      mbSecondary
    );

    // Derive canonical genres from Deezer album genres + artist seed genres.
    const rawGenres: Array<string | null> = [];
    for (const g of detail.genres?.data || []) {
      rawGenres.push(canonicalizeGenre(g.name));
    }
    for (const g of extra.artistGenres || []) {
      rawGenres.push(g);
    }
    const genres = uniqueStrings(rawGenres);
    if (genres.length === 0) genres.push("Pop");

    // Build canonical tracklist with accurate disc and track numbers.
    const tracks: CanonicalTrack[] = [];
    let maxDisc = 1;
    for (let i = 0; i < rawTracks.length; i++) {
      const t = rawTracks[i];
      if (!t || !t.id || !t.title) continue;
      const disc = t.disk_number && t.disk_number > 0 ? t.disk_number : 1;
      if (disc > maxDisc) maxDisc = disc;
      const trackNumber = t.track_position && t.track_position > 0 ? t.track_position : i + 1;
      const featured = uniqueStrings([
        ...extractFeaturedFromTitle(t.title),
        ...(t.contributors || [])
          .filter((c) => c.name && normalizeText(c.name) !== normalizeText(artistName))
          .map((c) => c.name),
      ]);
      tracks.push({
        id: trackExternalId(t.id),
        deezerTrackId: t.id,
        title: t.title,
        disc,
        trackNumber,
        durationSec: Math.max(0, Math.round(t.duration || 0)),
        explicit: Boolean(t.explicit_lyrics),
        isrc: t.isrc || undefined,
        rank: t.rank || undefined,
        artistName: t.artist?.name || artistName,
        featuredArtists: featured.length > 0 ? featured : undefined,
      });
    }

    // Sort tracks cleanly by (disc, trackNumber).
    tracks.sort((a, b) => (a.disc - b.disc) || (a.trackNumber - b.trackNumber));

    const curation = [...(usableCachedAlbum?.curation || []), ...(extra.extraCuration || [])]
      .filter((tag) => tag !== "New Release");
    if (
      releaseType === "album" &&
      year > 0 &&
      year <= 2016 &&
      (extra.isClassicArtist || (detail.fans || 0) >= 80_000)
    ) {
      curation.push("Classic");
    }

    const totalDuration =
      detail.duration && detail.duration > 0
        ? detail.duration
        : tracks.reduce((acc, t) => acc + t.durationSec, 0);

    const canonical: CanonicalAlbum = {
      id: albumId,
      deezerAlbumId,
      artistId,
      deezerArtistId: detail.artist.id,
      artistName,
      title: detail.title,
      releaseDate,
      sourceReleaseDate,
      year,
      releaseType,
      genres,
      label: detail.label || "",
      upc: detail.upc || undefined,
      fans: detail.fans || 0,
      durationSec: totalDuration,
      trackCount: tracks.length,
      discCount: maxDisc,
      coverXL,
      coverBig,
      releaseGroupMbid,
      curation: uniqueStrings(curation),
      tracks,
    };

    this.cache.set(metaKey, canonical, 7 * DAY_MS);
    return canonical;
  }

  buildAlbumItem(album: CanonicalAlbum, chartBonus = 0): KindItem {
    const safeIndex = computeAlbumOrderIndex(album);
    const { year, unixSec } = parseReleaseDate(album.releaseDate);
    const effectiveYear = album.year || year;
    const decade = decadeOfYear(effectiveYear);
    const rating = popularityToRating(album.fans, chartBonus + (album.curation.includes("Charting") ? 0.5 : 0));

    const art = makeArt(album.coverXL, album.coverBig);
    const curation = album.curation.filter((tag) => tag !== "New Release" && tag !== "Recent Release");
    // Legacy MusicBrainz-enriched entries may have lost the source edition's release date.
    const sourceDate = album.sourceReleaseDate ?? (album.releaseGroupMbid ? "" : album.releaseDate);
    const artistName = album.artistName.trim();
    const hasIdentity = album.title.trim() && artistName && !/^(?:unknown artist|artist(?: \d+)?)$/i.test(artistName);
    if (hasIdentity && art.length > 0 && this.isRecentRelease(sourceDate) &&
        (album.releaseType === "album" || album.releaseType === "ep") &&
        album.tracks.some((track) => track.deezerTrackId > 0 && track.title.trim())) {
      curation.push("Recent Release");
    }

    const summaryParts: string[] = [];
    summaryParts.push(album.artistName);
    if (effectiveYear > 0) summaryParts.push(String(effectiveYear));
    if (album.genres[0]) summaryParts.push(album.genres[0]);
    summaryParts.push(`${album.trackCount} track${album.trackCount === 1 ? "" : "s"}`);
    if (album.durationSec > 0) summaryParts.push(formatDuration(album.durationSec));
    if (album.label) summaryParts.push(album.label);

    const fields: Record<string, unknown> = {
      genres: album.genres,
      decade,
      curation,
      releaseType: album.releaseType,
      popularity: album.fans,
      artistName: album.artistName,
      albumTitle: album.title,
      duration: album.durationSec,
      trackCount: album.trackCount,
      discCount: album.discCount,
    };
    if (album.label) fields.label = album.label;
    if (album.upc) fields.upc = album.upc;
    if (album.releaseGroupMbid) fields.releaseGroupMbid = album.releaseGroupMbid;

    return {
      id: album.id,
      level: "album",
      parentId: album.artistId,
      index: safeIndex,
      title: album.title,
      summary: summaryParts.join(" · "),
      year: effectiveYear || undefined,
      released: unixSec || undefined,
      rating,
      childCount: album.trackCount,
      leafCount: album.trackCount,
      art,
      fields,
      hints: {
        albumId: album.id,
        deezerAlbumId: album.deezerAlbumId,
        deezerArtistId: album.deezerArtistId,
        artistName: album.artistName,
        albumTitle: album.title,
        year: effectiveYear,
        releaseType: album.releaseType,
        trackCount: album.trackCount,
        discCount: album.discCount,
        upc: album.upc,
        releaseGroupMbid: album.releaseGroupMbid,
      },
      etag: `al5-${album.deezerAlbumId}-${album.trackCount}-${curation.join(",")}-${safeIndex}`,
    };
  }

  buildTrackItems(album: CanonicalAlbum): KindItem[] {
    const { year, unixSec } = parseReleaseDate(album.releaseDate);
    const effectiveYear = album.year || year;
    const decade = decadeOfYear(effectiveYear);
    const art = makeArt(album.coverXL, album.coverBig);

    return album.tracks.map((tr, idx) => {
      const rankRating = tr.rank
        ? Math.min(9.9, Math.max(5.5, 5.5 + (Math.min(tr.rank, 1_000_000) / 1_000_000) * 4.2))
        : popularityToRating(album.fans, 0);

      const fields: Record<string, unknown> = {
        genres: album.genres,
        decade,
        releaseType: album.releaseType,
        artistName: tr.artistName || album.artistName,
        albumTitle: album.title,
        disc: tr.disc,
        duration: tr.durationSec,
        explicit: tr.explicit,
        popularity: tr.rank || album.fans,
      };
      if (tr.isrc) fields.isrc = tr.isrc;
      if (tr.featuredArtists && tr.featuredArtists.length > 0) {
        fields.featuredArtists = tr.featuredArtists;
      }

      return {
        id: tr.id,
        level: "track",
        parentId: album.id,
        index: idx + 1,
        title: tr.title,
        summary: `${tr.artistName || album.artistName} · ${album.title} · ${formatDuration(tr.durationSec)}`,
        year: effectiveYear || undefined,
        released: unixSec || undefined,
        rating: Math.round(rankRating * 10) / 10,
        playable: true,
        art,
        fields,
        recording: recordingOf(tr.isrc),
        hints: {
          albumId: album.id,
          deezerAlbumId: album.deezerAlbumId,
          deezerTrackId: tr.deezerTrackId,
          deezerArtistId: album.deezerArtistId,
          artistName: album.artistName,
          trackArtistName: tr.artistName || album.artistName,
          albumTitle: album.title,
          year: effectiveYear,
          releaseType: album.releaseType,
          disc: tr.disc,
          trackNumber: tr.trackNumber,
          trackCount: album.trackCount,
          discCount: album.discCount,
          durationSec: tr.durationSec,
          isrc: tr.isrc,
          upc: album.upc,
        },
        etag: `tr5-${tr.deezerTrackId}-${tr.disc}-${idx + 1}-${tr.durationSec}`,
      };
    });
  }

  /**
   * Choose the best non-duplicate albums for an artist (charting/new releases + highest-fan studio albums).
   */
  selectArtistAlbums(
    deezerArtistId: number,
    seedEntry?: ArtistSeedEntry,
    maxAlbums = 4
  ): Array<{ albumId: number; extraCuration: string[] }> {
    const rawAlbums = this.dz.getArtistAlbums(deezerArtistId, 30);
    const chosen: Array<{ albumId: number; extraCuration: string[] }> = [];
    const seenIds = new Set<number>();
    const seenTitleKeys = new Set<string>();

    const addAlbum = (albumId: number, title: string, extraCuration: string[]) => {
      if (!albumId || seenIds.has(albumId)) return false;
      const tKey = normalizeText(stripEditionSuffix(title));
      if (tKey && seenTitleKeys.has(tKey)) return false;
      seenIds.add(albumId);
      if (tKey) seenTitleKeys.add(tKey);
      chosen.push({ albumId, extraCuration: uniqueStrings(extraCuration) });
      return true;
    };

    const byId = new Map<number, DeezerAlbumSummary>();
    for (const a of rawAlbums) {
      if (a && a.id) byId.set(a.id, a);
    }

    // 1. Seed charting / new-release albums first
    if (seedEntry) {
      for (const cid of seedEntry.chartAlbumIds) {
        if (chosen.length >= maxAlbums) break;
        const known = byId.get(cid);
        addAlbum(cid, known?.title || String(cid), ["Charting"]);
      }
    }

    // Filter artist's discography: prefer clean studio albums & EPs over remixes/B-sides/live/compilations/variants
    const studioAlbums = rawAlbums.filter((a) => {
      if (isDerivativeAlbumEdition(a.title) || isRemixOrBSideEdition(a.title)) return false;
      const rt = classifyReleaseType(a.record_type, a.title);
      return rt === "album" || rt === "ep";
    });
    const nonDerivative = rawAlbums.filter(
      (a) => !isDerivativeAlbumEdition(a.title) && !isRemixOrBSideEdition(a.title)
    );
    const pool = studioAlbums.length > 0 ? studioAlbums : nonDerivative.length > 0 ? nonDerivative : rawAlbums;

    // 2. For non-classic artists (or genuinely popular recent studio releases), include newest original album
    const originalByDate = pool
      .filter((a) => !isReissueEdition(a.title) && classifyReleaseType(a.record_type, a.title) === "album")
      .sort((a, b) => {
        const da = parseReleaseDate(a.release_date).unixSec;
        const db = parseReleaseDate(b.release_date).unixSec;
        return db - da;
      });
    const newest = originalByDate[0];
    if (newest && chosen.length < maxAlbums) {
      // Avoid putting low-fan vault/archival drops ahead of a classic artist's iconic studio albums.
      const isStrongRecent = this.isRecentRelease(newest.release_date) && (!seedEntry?.classic || (newest.fans || 0) >= 25_000);
      if (isStrongRecent || !seedEntry?.classic) {
        addAlbum(newest.id, newest.title, []);
      }
    }

    // 3. Highest-fan studio albums (the artist's essential / classic albums)
    const byFans = [...pool].sort((a, b) => {
      const aIsAlbum = classifyReleaseType(a.record_type, a.title) === "album" ? 1 : 0;
      const bIsAlbum = classifyReleaseType(b.record_type, b.title) === "album" ? 1 : 0;
      if (aIsAlbum !== bIsAlbum) return bIsAlbum - aIsAlbum;
      const aReissue = isReissueEdition(a.title) ? 1 : 0;
      const bReissue = isReissueEdition(b.title) ? 1 : 0;
      // Prefer canonical original release over an equally popular reissue
      const aScore = (a.fans || 0) * (aReissue ? 0.65 : 1);
      const bScore = (b.fans || 0) * (bReissue ? 0.65 : 1);
      return bScore - aScore;
    });
    for (const al of byFans) {
      if (chosen.length >= maxAlbums) break;
      const cur: string[] = [];
      if (seedEntry?.classic) cur.push("Classic");
      addAlbum(al.id, al.title, cur);
    }

    return chosen;
  }

  /**
   * POST /ether/v1/kinds/music/browse
   * Walks artist -> album -> track and artist -> concert cleanly with cursor pagination.
   */
  browse(req: KindBrowseRequest): KindPage {
    if (req.level === "playlist") return this.browsePlaylists(String(req.cursor || ""));
    const level = (req.level || "artist") as "artist" | "album" | "track" | "concert";
    const limit = Math.max(1, Math.min(200, Number(req.limit || 200)));
    const offset = Math.max(0, Number(req.cursor || 0) || 0);
    const caps = sizeCaps(this.settings.curatedSize);

    if (level === "artist") {
      if (offset === 0) {
        this.cache.sweepLegacyBloat(120);
      }
      const seed = this.getCuratedSeed(false);
      // Paginate artist hydration in chunks of <= 18 per page so Wave 0 stays well under Deezer's 50/5s window.
      const pageSize = Math.min(limit, 18);
      const rawSlice = seed.artists.slice(offset, offset + pageSize);
      const enriched: KindItem[] = [];
      let consecutiveMisses = 0;
      for (const entry of rawSlice) {
        if (!entry.pictureXL && consecutiveMisses >= 3) {
          enriched.push(this.buildArtistItem(entry));
          continue;
        }
        const hydrated = this.enrichArtistSeedEntry(entry);
        if (!hydrated.pictureXL) consecutiveMisses++;
        else consecutiveMisses = 0;
        enriched.push(this.buildArtistItem(hydrated));
      }
      this.recordArtlessArtists(enriched);
      const nextCursor = offset + rawSlice.length < seed.artists.length ? String(offset + rawSlice.length) : undefined;
      return { items: enriched, nextCursor, total: seed.artists.length };
    }

    if (level === "album") {
      const deezerArtistId = parseNumericId(String(req.parentId || ""), "ar-");
      if (!deezerArtistId) return { items: [] };
      const seed = this.getCuratedSeed(false);
      const seedEntry = seed.artists.find((a) => a.deezerId === deezerArtistId);
      const chosen = this.selectArtistAlbums(deezerArtistId, seedEntry, caps.albumsPerArtist);

      const albums: KindItem[] = [];
      for (let i = 0; i < chosen.length; i++) {
        const canonical = this.loadCanonicalAlbum(chosen[i].albumId, {
          artistGenres: seedEntry?.genres,
          extraCuration: chosen[i].extraCuration,
          isClassicArtist: seedEntry?.classic,
          // Keep initial bulk sync fast; MusicBrainz enriches on /resolve, /items/:id, and /changes.
          allowMusicBrainz: false,
        });
        if (!canonical) continue;
        // Ensure parentId matches requested artist (for collab/featured albums that credit another primary artist)
        const item = this.buildAlbumItem(canonical, seedEntry?.chartBonus || 0);
        if (canonical.deezerArtistId && canonical.deezerArtistId !== deezerArtistId) {
          this.recordAlbumParentOverrides([[canonical.deezerAlbumId, deezerArtistId]]);
        }
        item.parentId = artistExternalId(deezerArtistId);
        albums.push(item);
      }

      const slice = albums.slice(offset, offset + limit);
      const nextCursor = offset + slice.length < albums.length ? String(offset + slice.length) : undefined;
      return { items: slice, nextCursor, total: albums.length };
    }

    if (level === "track") {
      const deezerAlbumId = parseNumericId(String(req.parentId || ""), "al-");
      if (!deezerAlbumId) return { items: [] };
      const canonical = this.loadCanonicalAlbum(deezerAlbumId, { allowMusicBrainz: false });
      if (!canonical) return { items: [] };
      const tracks = this.buildTrackItems(canonical);
      const slice = tracks.slice(offset, offset + limit);
      const nextCursor = offset + slice.length < tracks.length ? String(offset + slice.length) : undefined;
      return { items: slice, nextCursor, total: tracks.length };
    }

    if (level === "concert") {
      const parentRaw = String(req.parentId || "").trim();
      let list: CuratedConcert[];
      if (parentRaw) {
        const deezerArtistId = parseNumericId(parentRaw, "ar-");
        if (!deezerArtistId) return { items: [] };
        list = getCuratedConcertsForArtist(deezerArtistId);
      } else {
        list = CURATED_CONCERTS;
      }
      const items = list.map((c, idx) => buildConcertItem(c, idx + 1));
      const slice = items.slice(offset, offset + limit);
      const nextCursor = offset + slice.length < items.length ? String(offset + slice.length) : undefined;
      return { items: slice, nextCursor, total: items.length };
    }

    return { items: [] };
  }

  /**
   * Record any stub artists (0 albums in batch) and stub albums (0 tracks in batch)
   * created by live search() or expand() into a small bounded KV queue for later
   * draining in changes(), avoiding O(N) full-library scans.
   */
  recordStubsFromItems(items: KindItem[]): void {
    if (!items || items.length === 0) return;

    const artistsWithAlbums = new Set<string>();
    const albumsWithTracks = new Set<string>();
    const stubAlbums: string[] = [];
    const stubArtists: string[] = [];

    for (const it of items) {
      if (!it || !it.id) continue;
      if (it.level === "album" && it.parentId) artistsWithAlbums.add(it.parentId);
      if (it.level === "track" && it.parentId) albumsWithTracks.add(it.parentId);
    }
    for (const it of items) {
      if (!it || !it.id) continue;
      if (it.level === "album" && !albumsWithTracks.has(it.id)) {
        stubAlbums.push(it.id);
      } else if (it.level === "artist" && !artistsWithAlbums.has(it.id)) {
        stubArtists.push(it.id);
      }
    }
    if (stubAlbums.length === 0 && stubArtists.length === 0) return;

    const nowMs = this.env.now();
    const tried = pruneAndCapTried(this.cache.get<Record<string, number>>(BACKFILL_TRIED_KEY), nowMs);
    const existingRaw = this.cache.get<StubBackfillEntry[]>(BACKFILL_QUEUE_KEY);
    const queue: StubBackfillEntry[] = Array.isArray(existingRaw)
      ? existingRaw.filter((e) => e && (e.kind === "artist" || e.kind === "album" || e.kind === "artistArt") && typeof e.id === "string")
      : [];
    const queuedIds = new Set(queue.map((e) => e.id));

    let added = 0;
    // Queue stub albums ahead of stub artists (cheaper and immediately makes albums playable).
    for (const id of stubAlbums) {
      if (queuedIds.has(id) || tried[id]) continue;
      queuedIds.add(id);
      queue.push({ kind: "album", id, queuedAt: nowMs });
      added++;
    }
    for (const id of stubArtists) {
      if (queuedIds.has(id) || tried[id]) continue;
      queuedIds.add(id);
      queue.push({ kind: "artist", id, queuedAt: nowMs });
      added++;
    }
    if (added === 0) return;

    // Enforce bounded queue cap (drop oldest entries if over limit).
    const bounded = queue.length > MAX_BACKFILL_QUEUE ? queue.slice(queue.length - MAX_BACKFILL_QUEUE) : queue;
    this.cache.set(BACKFILL_QUEUE_KEY, bounded, BACKFILL_QUEUE_TTL_MS);
  }

  /**
   * Drain queued stub artists and stub albums within a strict time budget.
   * Zero-cost instant no-op when the queue is empty; never scans the whole library.
   * Propagates __ETHER_FAULT__ and abort errors instead of swallowing them.
   */
  drainStubBackfill(budgetMs: number): KindItem[] {
    if (!(budgetMs > 1500)) return [];

    const existingRaw = this.cache.get<StubBackfillEntry[]>(BACKFILL_QUEUE_KEY);
    const queue: StubBackfillEntry[] = Array.isArray(existingRaw)
      ? existingRaw.filter((e) => e && (e.kind === "artist" || e.kind === "album" || e.kind === "artistArt") && typeof e.id === "string")
      : [];
    if (queue.length === 0) return [];

    const startMs = this.env.now();
    const left = () => budgetMs - (this.env.now() - startMs);
    const nowMs = this.env.now();
    const tried = pruneAndCapTried(this.cache.get<Record<string, number>>(BACKFILL_TRIED_KEY), nowMs);

    const out: KindItem[] = [];
    const seenOut = new Set<string>();
    const pushOut = (it: KindItem) => {
      if (!it || !it.id || seenOut.has(it.id)) return;
      seenOut.add(it.id);
      out.push(it);
    };

    const remaining: StubBackfillEntry[] = [];
    const deferredAlbums: StubBackfillEntry[] = [];
    let completedAlbums = 0;
    let completedArtists = 0;
    let hitRateLimit = false;

    // Portraits first: one cheap read each, and they are what a viewer sees first.
    queue.sort((a, b) => Number(b.kind === "artistArt") - Number(a.kind === "artistArt"));
    const seedArtists = queue.some((e) => e.kind === "artistArt") ? this.getCuratedSeed(false).artists : [];
    for (let i = 0; i < queue.length; i++) {
      const entry = queue[i];
      if (entry.kind === "artistArt") {
        if (tried[`art:${entry.id}`]) continue;
        if (hitRateLimit || left() < 600) {
          remaining.push(entry);
          continue;
        }
        const deezerId = parseNumericId(entry.id, "ar-");
        const seedEntry = seedArtists.find((a) => a.deezerId === deezerId);
        tried[`art:${entry.id}`] = this.env.now();
        if (!deezerId || !seedEntry) continue;
        try {
          const hydrated = this.enrichArtistSeedEntry(seedEntry);
          const xl = cleanArtUrl(hydrated.pictureXL);
          const big = cleanArtUrl(hydrated.pictureBig);
          if (xl || big) {
            this.cache.set(`${ARTIST_ART_KEY}${deezerId}`, { xl, big }, 30 * DAY_MS);
            pushOut(this.buildArtistItem(hydrated));
            completedArtists++;
          }
        } catch (err) {
          rethrowHostFault(err);
          if (err instanceof RateLimitError) {
            hitRateLimit = true;
            delete tried[`art:${entry.id}`];
            remaining.push(entry);
          }
        }
        continue;
      }
      if (tried[entry.id]) continue;

      const minNeeded = entry.kind === "artist" ? 2500 : 1200;
      if (hitRateLimit || left() < minNeeded) {
        remaining.push(entry);
        continue;
      }

      if (entry.kind === "album") {
        try {
          const tracks = this.browse({ level: "track", parentId: entry.id, limit: 200 }).items || [];
          tried[entry.id] = this.env.now();
          if (tracks.length > 0) {
            const cachedCanonical = this.cache.get<CanonicalAlbum>(`album_v2:${entry.id}`);
            if (cachedCanonical) pushOut(this.buildAlbumItem(cachedCanonical));
            for (const tr of tracks) pushOut(tr);
            completedAlbums++;
          }
        } catch (err) {
          rethrowHostFault(err);
          if (err instanceof RateLimitError) {
            hitRateLimit = true;
            remaining.push(entry);
          } else {
            tried[entry.id] = this.env.now();
            this.env.log("warn", `backfill: failed album ${entry.id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        continue;
      }

      // entry.kind === "artist"
      try {
        const albums = this.browse({ level: "album", parentId: entry.id, limit: 50 }).items || [];
        const concerts = this.browse({ level: "concert", parentId: entry.id, limit: 20 }).items || [];
        tried[entry.id] = this.env.now();
        for (const co of concerts) pushOut(co);
        for (const alb of albums) {
          pushOut(alb);
          if (left() < 1200) {
            deferredAlbums.push({ kind: "album", id: alb.id, queuedAt: nowMs });
            continue;
          }
          try {
            const tracks = this.browse({ level: "track", parentId: alb.id, limit: 200 }).items || [];
            tried[alb.id] = this.env.now();
            for (const tr of tracks) pushOut(tr);
          } catch (trackErr) {
            rethrowHostFault(trackErr);
            if (trackErr instanceof RateLimitError) {
              hitRateLimit = true;
              deferredAlbums.push({ kind: "album", id: alb.id, queuedAt: nowMs });
            } else {
              tried[alb.id] = this.env.now();
              this.env.log("warn", `backfill: failed tracks for ${alb.id}: ${trackErr instanceof Error ? trackErr.message : String(trackErr)}`);
            }
          }
        }
        if (albums.length > 0 || concerts.length > 0) completedArtists++;
      } catch (err) {
        rethrowHostFault(err);
        if (err instanceof RateLimitError) {
          hitRateLimit = true;
          remaining.push(entry);
        } else {
          tried[entry.id] = this.env.now();
          this.env.log("warn", `backfill: failed artist ${entry.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    const nextQueue = [...deferredAlbums, ...remaining].slice(0, MAX_BACKFILL_QUEUE);
    if (nextQueue.length > 0) {
      this.cache.set(BACKFILL_QUEUE_KEY, nextQueue, BACKFILL_QUEUE_TTL_MS);
    } else {
      this.cache.delete(BACKFILL_QUEUE_KEY);
    }
    this.cache.set(BACKFILL_TRIED_KEY, pruneAndCapTried(tried, this.env.now()), 7 * DAY_MS);

    if (out.length > 0) {
      this.env.log(
        "info",
        `backfill: completed ${completedArtists} artists and ${completedAlbums} albums (${out.length} items, ${nextQueue.length} queued)`
      );
    }
    return out;
  }

  /**
   * POST /ether/v1/kinds/music/changes
   * Incremental 6h chart/new-release refresh with deletes: [] so viewer-searched,
   * expanded, saved, and played items are NEVER wiped out by a full rewalk diff.
   */
  changes(since: string): KindChangePage {
    const cleanupPrefix = "v7-curation:";
    if (since && (!since.startsWith("v7-") || since.startsWith(cleanupPrefix)) && this.env.kinds) {
      const cursor = since.startsWith(cleanupPrefix) ? since.slice(cleanupPrefix.length) : "";
      const page = this.env.kinds.items("music", cursor, 500);
      const upserts = page.items.flatMap((item) => {
        const curation = item.fields?.curation;
        if (!Array.isArray(curation) || !curation.includes("New Release")) return [];
        return [{
          ...item,
          fields: { ...item.fields, curation: curation.filter((tag) => tag !== "New Release") },
          etag: undefined,
        }];
      });
      // Ether commits checkpoint pages before advancing the cursor. Replaying a
      // page after an interruption is safe even if its items were already fixed.
      return {
        upserts,
        checkpoint: true,
        nextCursor: page.nextCursor ? cleanupPrefix + page.nextCursor : this.currentBucket(),
        complete: !page.nextCursor,
      };
    }
    this.cache.sweepLegacyBloat(120);
    const bucket = this.currentBucket();
    // Initial probe after /browse walk: record baseline cursor without duplicating work.
    if (!since) {
      return { upserts: [], deletes: [], nextCursor: this.env.kinds ? cleanupPrefix : bucket, complete: true };
    }
    if (since === bucket) {
      const sameStart = this.env.now();
      const upserts: KindItem[] = [];
      const seen = new Set<string>();
      this.refreshPlaylists(bucket, 12_000, (it) => {
        if (it?.id && !seen.has(it.id)) {
          seen.add(it.id);
          upserts.push(it);
        }
      });
      for (const it of this.drainStubBackfill(18_000 - (this.env.now() - sameStart))) {
        if (!seen.has(it.id)) upserts.push(it);
      }
      return { upserts, deletes: [], nextCursor: bucket, complete: true };
    }

    // Refresh curated artists, video concerts & top albums cleanly (broader refresh on v6 migration).
    const isMigration = !/^v[67]-/.test(since);
    const seed = this.getCuratedSeed(true);
    const upserts: KindItem[] = [];
    const seenIds = new Set<string>();
    const pushItem = (it: KindItem) => {
      if (!it || !it.id || seenIds.has(it.id)) return;
      seenIds.add(it.id);
      upserts.push(it);
    };
    const startMs = this.env.now();

    // On v5 migration, re-emit all curated video concert artists + all 82 concerts so an
    // incremental sync immediately refreshes concert artwork & metadata without fullWalk
    // (bounded Deezer artist hydrations so we never trip 429).
    if (isMigration) {
      const concertArtists = seed.artists.filter((a) => a.hasConcert);
      let hydratedCount = 0;
      for (const ar of concertArtists) {
        let current = ar;
        if (!current.pictureXL && hydratedCount < 14 && this.env.now() - startMs < 10000) {
          try {
            current = this.enrichArtistSeedEntry(ar);
            hydratedCount++;
          } catch (err) {
            rethrowHostFault(err);
            // Respect Deezer rate limit gracefully; artist portrait fills on next refresh/browse.
            hydratedCount = 14;
          }
        }
        pushItem(this.buildArtistItem(current));
        const concerts = getCuratedConcertsForArtist(current.deezerId);
        for (let ci = 0; ci < concerts.length; ci++) {
          pushItem(buildConcertItem(concerts[ci], ci + 1));
        }
      }
      // Guarantee every curated concert is emitted even if its artist wasn't in the capped slice.
      for (const c of CURATED_CONCERTS) {
        const cid = `co-${c.slug}`;
        if (!seenIds.has(cid)) {
          pushItem(buildConcertItem(c, 1));
        }
      }
    }

    const maxArtists = isMigration ? Math.min(seed.artists.length, 16) : 20;
    const albumsPerArtist = isMigration ? 1 : 2;
    const refreshedArtists = seed.artists.slice(0, maxArtists);
    for (const ar of refreshedArtists) {
      if (this.env.now() - startMs > 22000) break;
      pushItem(this.buildArtistItem(ar));
      const concerts = getCuratedConcertsForArtist(ar.deezerId);
      for (let ci = 0; ci < concerts.length; ci++) {
        pushItem(buildConcertItem(concerts[ci], ci + 1));
      }
      try {
        const topAlbs = this.selectArtistAlbums(ar.deezerId, ar, albumsPerArtist);
        for (let i = 0; i < topAlbs.length; i++) {
          const canonical = this.loadCanonicalAlbum(topAlbs[i].albumId, {
            artistGenres: ar.genres,
            extraCuration: topAlbs[i].extraCuration,
            isClassicArtist: ar.classic,
            allowMusicBrainz: !isMigration && i === 0,
          });
          if (!canonical) continue;
          const albItem = this.buildAlbumItem(canonical, ar.chartBonus);
          albItem.parentId = artistExternalId(ar.deezerId);
          pushItem(albItem);
          for (const tr of this.buildTrackItems(canonical)) {
            pushItem(tr);
          }
        }
      } catch (err) {
        rethrowHostFault(err);
        // If Deezer rate limit is reached mid-migration, keep all already-collected upserts cleanly.
        break;
      }
    }

    this.refreshPlaylists(bucket, 20_000 - (this.env.now() - startMs), pushItem);
    this.recordArtlessArtists(upserts);
    // Drain any queued stub artists/albums from prior search()/expand() calls within remaining budget.
    const remainingBudget = 26_000 - (this.env.now() - startMs);
    for (const bf of this.drainStubBackfill(remainingBudget)) {
      pushItem(bf);
    }

    return { upserts, deletes: [], nextCursor: bucket, complete: true };
  }

  /**
   * POST /ether/v1/kinds/music/search
   * Live search across Deezer artists, albums, and tracks within interactive budget (~1.6s).
   * Always includes parent artists for matched albums and hydrates top album tracklists
   * so matched albums are immediately playable.
   */
  search(query: string, limit = 40): KindPage {
    const q = String(query || "").trim();
    if (!q) return { items: [] };

    // A Deezer link or an item id names one item: answer with exactly it (and the parents
    // and tracks it needs, parents first) so Ether stores and keeps it.
    const ref = parseMusicReference(q);
    if (ref) {
      const exact = this.exactItems(ref);
      if (exact.length > 0) return { items: exact };
      if (ref.isLink) return { items: [] };
    }
    // An ISRC, a barcode, a MusicBrainz link or a link that carries names resolves to the
    // Deezer item it names; a link with only slug words searches those words.
    const lookup = parseMusicLookup(q);
    if (lookup) {
      if (lookup.by === "text") return this.search(lookup.text, limit);
      const found = this.lookupItems(lookup);
      if (found.items.length > 0) return { items: found.items };
      // Names that match nothing exactly are searched as text.
      if (found.fallbackText) return this.search(found.fallbackText, limit);
      if (lookup.isLink) return { items: [] };
    }

    const startMs = this.env.now();
    const elapsed = () => this.env.now() - startMs;
    const deadlineMs = startMs + SEARCH_TOTAL_MS;
    const remaining = (until: number, max: number) => Math.min(max, until - elapsed());
    const wantsNovelty = /\b(?:tribute|karaoke|lullab(?:y|ies)|remix(?:es)?|tabata|8-?bit|salute|cover)\b/i.test(q);
    const out: KindItem[] = [];
    const emittedIds = new Set<string>();
    const artistIdxById = new Map<string, number>();
    const pushUnique = (item: KindItem) => {
      if (!item || !item.id || emittedIds.has(item.id)) return;
      emittedIds.add(item.id);
      if (item.level === "artist") {
        artistIdxById.set(item.id, out.length);
      }
      out.push(item);
    };

    const ensureArtist = (
      ar: { id: number; name: string; picture_xl?: string; picture_big?: string; nb_fan?: number; nb_album?: number },
      hydrateIfSparse = false
    ) => {
      const extId = artistExternalId(ar.id);
      const existingIdx = artistIdxById.get(extId);
      let data = ar;
      if (hydrateIfSparse && !(data.nb_fan && data.nb_fan > 0) && elapsed() < SEARCH_HYDRATE_UNTIL_MS) {
        const full = this.dz.getArtist(ar.id, remaining(SEARCH_TOTAL_MS, SEARCH_REQUEST_TIMEOUT_MS));
        // Only an answer about the artist asked for may fill in its details.
        if (full && (!full.id || full.id === ar.id)) {
          data = {
            id: ar.id,
            name: full.name || ar.name,
            picture_xl: full.picture_xl || ar.picture_xl,
            picture_big: full.picture_big || ar.picture_big,
            nb_fan: full.nb_fan || ar.nb_fan,
            nb_album: full.nb_album || ar.nb_album,
          };
        }
      }
      const built = this.buildArtistItem({
        deezerId: data.id,
        name: data.name,
        pictureXL: data.picture_xl || "",
        pictureBig: data.picture_big || "",
        fans: data.nb_fan || 0,
        nbAlbum: data.nb_album || 0,
        genres: [],
        curation: [],
        chartAlbumIds: [],
        newReleaseAlbumIds: [],
        classic: false,
        era: "2020s",
        chartBonus: 0,
        latestReleaseSec: 0,
        latestYear: 0,
      });
      if (existingIdx !== undefined) {
        // Upgrade sparse artist stub if we now have fan count / artwork.
        if ((data.nb_fan || 0) > 0) {
          out[existingIdx] = built;
        }
        return;
      }
      pushUnique(built);
    };

    // 0. Instant curated concert matches (0ms, zero network calls)
    const matchedCuratedConcerts = searchCuratedConcerts(q, 6);
    for (let ci = 0; ci < matchedCuratedConcerts.length; ci++) {
      const c = matchedCuratedConcerts[ci];
      ensureArtist({ id: c.deezerArtistId, name: c.artistName }, ci === 0);
      pushUnique(buildConcertItem(c, ci + 1));
    }

    // 1. Live search artists and albums.
    const rawArtists = this.dz.searchArtists(q, 6, SEARCH_REQUEST_TIMEOUT_MS);
    // Skip 0-album ghost duplicates and deduplicate by normalized name (keeping highest fan count).
    const artistsByName = new Map<string, (typeof rawArtists)[number]>();
    for (const a of rawArtists) {
      if (!a?.id || !a.name) continue;
      if (typeof a.nb_album === "number" && a.nb_album <= 0) continue;
      if (!wantsNovelty && isTributeOrNoveltyRelease(a.name)) continue;
      const key = normalizeText(a.name);
      const prev = artistsByName.get(key);
      if (!prev || (a.nb_fan || 0) > (prev.nb_fan || 0)) {
        artistsByName.set(key, a);
      }
    }
    const artists = Array.from(artistsByName.values())
      .sort((a, b) => (b.nb_fan || 0) - (a.nb_fan || 0))
      .slice(0, 4);

    const rawAlbums = elapsed() < SEARCH_LOOKUP_UNTIL_MS
      ? this.dz.searchAlbums(q, 8, remaining(SEARCH_LOOKUP_UNTIL_MS, SEARCH_REQUEST_TIMEOUT_MS))
      : [];
    // Prioritize canonical full albums over EPs/singles and drop derivative/tribute spam.
    const filteredAlbums = rawAlbums.filter((al) => {
      if (!al?.id || !al.artist?.id) return false;
      if (isDerivativeAlbumEdition(al.title)) return false;
      if (!wantsNovelty && isRemixOrBSideEdition(al.title)) return false;
      if (!wantsNovelty && isTributeOrNoveltyRelease(al.artist.name || "", al.title)) return false;
      return true;
    });
    const studioAlbumMatches = filteredAlbums.filter((al) => {
      const rt = classifyReleaseType(al.record_type, al.title);
      return rt === "album" || rt === "ep";
    });
    const candidateAlbums = studioAlbumMatches.length > 0 ? studioAlbumMatches : filteredAlbums;

    const albumsToHydrate: number[] = [];
    for (const al of candidateAlbums) {
      if (albumsToHydrate.length < 3 && !albumsToHydrate.includes(al.id)) {
        albumsToHydrate.push(al.id);
      }
    }

    // 2. If album search had fewer than 2 hits, pull top studio albums for the #1 matched artist
    if (artists[0] && albumsToHydrate.length < 2 && elapsed() < SEARCH_HYDRATE_UNTIL_MS) {
      const topArtistAlbums = this.dz.getArtistAlbums(artists[0].id, 8, remaining(SEARCH_TOTAL_MS, SEARCH_REQUEST_TIMEOUT_MS));
      for (const al of topArtistAlbums) {
        if (
          al.id &&
          !isDerivativeAlbumEdition(al.title) &&
          !isRemixOrBSideEdition(al.title) &&
          !albumsToHydrate.includes(al.id) &&
          albumsToHydrate.length < 2
        ) {
          albumsToHydrate.push(al.id);
        }
      }
    }

    // 3. Hydrate top albums + their primary artists & tracks FIRST so real studio releases
    //    (e.g. AC/DC - Back In Black) always have full metadata, rating, and tracks before
    //    any minor artist matches or cover singles.
    const artistGenresSeen = new Map<string, string[]>();
    const hydratedAlbums: CanonicalAlbum[] = [];
    for (let i = 0; i < albumsToHydrate.length; i++) {
      if (elapsed() > SEARCH_HYDRATE_UNTIL_MS) break;
      const canonical = this.loadCanonicalAlbum(albumsToHydrate[i], {
        allowMusicBrainz: false,
        timeoutMs: remaining(SEARCH_TOTAL_MS, SEARCH_REQUEST_TIMEOUT_MS),
        deadlineMs,
      });
      if (!canonical) continue;
      hydratedAlbums.push(canonical);
      // Hydrate the #1 album's artist with real fan count & portrait so e.g. AC/DC ranks authentically.
      ensureArtist({ id: canonical.deezerArtistId, name: canonical.artistName }, i === 0);
      if (canonical.genres.length > 0) {
        const prev = artistGenresSeen.get(canonical.artistId) || [];
        artistGenresSeen.set(canonical.artistId, uniqueStrings([...prev, ...canonical.genres]));
      }
      pushUnique(this.buildAlbumItem(canonical));
      for (const trItem of this.buildTrackItems(canonical)) {
        pushUnique(trItem);
      }
    }

    // Emit matched artists (skipping tiny namesake tribute acts when a famous album dominated the query).
    const maxHydratedAlbumFans = hydratedAlbums.reduce((m, a) => Math.max(m, a.fans || 0), 0);
    const normQuery = normalizeText(q);
    for (const a of artists) {
      const exactTitleCollision =
        !wantsNovelty &&
        maxHydratedAlbumFans >= 50_000 &&
        (a.nb_fan || 0) < 25_000 &&
        hydratedAlbums.some((ha) => normalizeText(ha.title) === normQuery && normalizeText(a.name) === normQuery);
      if (exactTitleCollision) continue;
      ensureArtist(a);
    }

    // Backfill real genres onto searched artists whose genre list defaulted to ["Pop"]
    // and attach any curated video concerts for matched artists.
    const matchedArtistIdsForConcerts: Array<{ deezerArtistId: number; artistName: string; genres: string[] }> = [];
    for (const item of out) {
      if (item.level === "artist") {
        const inferred = artistGenresSeen.get(item.id);
        if (inferred && inferred.length > 0 && item.fields) {
          item.fields.genres = inferred;
          if (typeof item.summary === "string" && item.summary.startsWith("Pop · ")) {
            item.summary = `${inferred.slice(0, 2).join(" / ")} · ${item.summary.slice("Pop · ".length)}`;
          }
        }
        const dzId = parseNumericId(item.id, "ar-");
        if (dzId > 0) {
          const genres = Array.isArray(item.fields?.genres) ? (item.fields!.genres as string[]) : [];
          matchedArtistIdsForConcerts.push({ deezerArtistId: dzId, artistName: item.title, genres });
        }
      }
    }
    for (const ma of matchedArtistIdsForConcerts) {
      const artistConcerts = getCuratedConcertsForArtist(ma.deezerArtistId);
      for (let ci = 0; ci < artistConcerts.length; ci++) {
        pushUnique(buildConcertItem(artistConcerts[ci], ci + 1));
      }
    }

    // Dynamic zero-auth concert film discovery when the query explicitly asks for live/concert
    // footage and curated matches were sparse.
    const looksConcertQuery = /\b(?:concert|live|unplugged|tour|stadium|wembley|pompeii|festival|montreux|basement|show|film)\b/i.test(q);
    if (looksConcertQuery && matchedCuratedConcerts.length < 2 && elapsed() < SEARCH_HYDRATE_UNTIL_MS) {
      const topArtist = matchedArtistIdsForConcerts[0];
      if (topArtist) {
        const liveHits = searchLiveConcerts(this.env, this.cache, q, topArtist, 550);
        for (let li = 0; li < liveHits.length; li++) {
          pushUnique(buildConcertItem(liveHits[li], li + 1));
        }
      }
    }

    // 4. Direct track search results (when searching by song title and budget remains)
    if (elapsed() < SEARCH_LOOKUP_UNTIL_MS + 600) {
      const tracks = this.dz.searchTracks(q, 6, remaining(SEARCH_TOTAL_MS, 1200));
      for (const tr of tracks) {
        if (!tr.id || !tr.album?.id || !tr.artist?.id) continue;
        if (!wantsNovelty && isTributeOrNoveltyRelease(tr.artist.name || "", tr.album.title || tr.title)) continue;
        if (!wantsNovelty && (isDerivativeAlbumEdition(tr.album.title || "") || isRemixOrBSideEdition(tr.album.title || ""))) continue;
        const extTrId = trackExternalId(tr.id);
        if (emittedIds.has(extTrId)) continue;
        const extAlbId = albumExternalId(tr.album.id);

        // Prefer cached or freshly hydrated canonical album so bare search stubs NEVER
        // clobber an existing full album record (summary, duration, childCount, year) or
        // pollute the library with 0-track / idx=0 cover singles.
        let canonical = this.cache.get<CanonicalAlbum>(`album_v2:${extAlbId}`);
        if (!canonical && elapsed() < SEARCH_TOTAL_MS - 400) {
          canonical = this.loadCanonicalAlbum(tr.album.id, { allowMusicBrainz: false, timeoutMs: remaining(SEARCH_TOTAL_MS, 900), deadlineMs });
        }
        if (canonical) {
          ensureArtist({ id: canonical.deezerArtistId, name: canonical.artistName });
          if (!emittedIds.has(extAlbId)) {
            pushUnique(this.buildAlbumItem(canonical));
          }
          const builtTracks = this.buildTrackItems(canonical);
          const matched = builtTracks.find((t) => t.id === extTrId);
          if (matched) {
            pushUnique(matched);
            continue;
          }
          // Skip emitting an orphaned/duplicate track ID that isn't part of the canonical album tracklist.
          if (builtTracks.some((t) => t.title.toLowerCase() === String(tr.title || "").toLowerCase())) {
            continue;
          }
        } else if (hydratedAlbums.length > 0) {
          // Already returned hydrated canonical albums for this query; don't inject bare cover stubs.
          continue;
        } else {
          ensureArtist({ id: tr.artist.id, name: tr.artist.name });
          if (!emittedIds.has(extAlbId)) {
            const rt = classifyReleaseType(undefined, tr.album.title);
            const fallbackIndex = computeAlbumOrderIndex({ releaseType: rt, title: tr.album.title, fans: 0 });
            pushUnique({
              id: extAlbId,
              level: "album",
              parentId: artistExternalId(tr.artist.id),
              index: fallbackIndex,
              title: tr.album.title,
              summary: tr.artist.name,
              rating: popularityToRating(tr.rank || 0),
              art: makeArt(tr.album.cover_xl, tr.album.cover_big),
              fields: {
                genres: ["Pop"],
                artistName: tr.artist.name,
                albumTitle: tr.album.title,
                releaseType: rt,
              },
              hints: {
                albumId: extAlbId,
                deezerAlbumId: tr.album.id,
                deezerArtistId: tr.artist.id,
                artistName: tr.artist.name,
                albumTitle: tr.album.title,
              },
            });
          }
          pushUnique({
            id: extTrId,
            level: "track",
            parentId: extAlbId,
            index: tr.track_position || 1,
            title: tr.title,
            summary: `${tr.artist.name} · ${tr.album.title} · ${formatDuration(tr.duration)}`,
            rating: tr.rank ? Math.round(Math.min(9.9, Math.max(5.5, 5.5 + (Math.min(tr.rank, 1_000_000) / 1_000_000) * 4.2)) * 10) / 10 : 5.5,
            playable: true,
            art: makeArt(tr.album.cover_xl, tr.album.cover_big),
            fields: {
              genres: ["Pop"],
              artistName: tr.artist.name,
              albumTitle: tr.album.title,
              duration: tr.duration,
              explicit: Boolean(tr.explicit_lyrics),
              disc: tr.disk_number || 1,
            },
            hints: {
              albumId: extAlbId,
              deezerAlbumId: tr.album.id,
              deezerTrackId: tr.id,
              deezerArtistId: tr.artist.id,
              artistName: tr.artist.name,
              albumTitle: tr.album.title,
              durationSec: tr.duration,
              disc: tr.disk_number || 1,
              trackNumber: tr.track_position || 1,
            },
          });
        }
      }
    }

    const capped = limit > 0 ? out.slice(0, Math.max(limit, 80)) : out;
    this.recordStubsFromItems(capped);
    return { items: capped, total: capped.length };
  }

  /**
   * Build a lightweight album KindItem directly from a Deezer /artist/{id}/albums summary
   * (zero extra HTTP calls). Tracks & full metadata hydrate on demand when the viewer opens the album.
   */
  buildAlbumSummaryItem(
    al: DeezerAlbumSummary,
    artist: { deezerId: number; name: string; genres: string[]; classic?: boolean; chartBonus?: number }
  ): KindItem {
    const albumId = albumExternalId(al.id);
    const releaseType = classifyReleaseType(al.record_type, al.title);
    const { year, unixSec } = parseReleaseDate(al.release_date);
    const decade = decadeOfYear(year);
    const safeIndex = computeAlbumOrderIndex({ releaseType, title: al.title, fans: al.fans || 0 });
    const rating = popularityToRating(al.fans || 0, artist.chartBonus || 0);

    const mappedGenre = al.genre_id ? DEEZER_GENRE_ID_TO_NAME[al.genre_id] : undefined;
    const genres = uniqueStrings([mappedGenre, ...artist.genres]);
    if (genres.length === 0) genres.push("Pop");

    const curation: string[] = [];
    if (releaseType === "album" && year > 0 && year <= 2016 && (artist.classic || (al.fans || 0) >= 80_000)) {
      curation.push("Classic");
    }

    const summaryParts: string[] = [artist.name];
    if (year > 0) summaryParts.push(String(year));
    if (releaseType !== "album") {
      summaryParts.push(RELEASE_TYPE_LABEL[releaseType]);
    } else if (genres[0]) {
      summaryParts.push(genres[0]);
    }

    const [coverXL, coverBig] = albumCovers(al);

    const fields: Record<string, unknown> = {
      genres,
      decade,
      curation,
      releaseType,
      popularity: al.fans || 0,
      artistName: artist.name,
      albumTitle: al.title,
    };
    if (al.explicit_lyrics) fields.explicit = true;

    return {
      id: albumId,
      level: "album",
      parentId: artistExternalId(artist.deezerId),
      index: safeIndex,
      title: al.title,
      summary: summaryParts.join(" · "),
      year: year || undefined,
      released: unixSec || undefined,
      rating,
      art: makeArt(coverXL, coverBig),
      fields,
      hints: {
        albumId,
        deezerAlbumId: al.id,
        deezerArtistId: artist.deezerId,
        artistName: artist.name,
        albumTitle: al.title,
        year,
        releaseType,
        hydrated: false,
      },
      etag: `al4s-${al.id}-${al.fans || 0}-${safeIndex}`,
    };
  }

  /**
   * On-demand Artist container expansion: fetches the artist's full discography
   * (1 Deezer call for up to 100 releases on page 1, well inside Ether's 1.8s firstOpenWait)
   * plus curated concerts, paginating mega-discographies (>100 releases) via cursor.
   */
  private expandArtist(parentId: string, cursor?: string): KindExpandResponse {
    const startMs = this.env.now();
    const deezerArtistId = parseNumericId(parentId, "ar-");
    if (!deezerArtistId) return { items: [], cursor: "" };

    const offset = Math.max(0, Number(cursor || 0) || 0);
    if (offset >= 400) return { items: [], cursor: "" };

    const page = this.dz.getArtistAlbumsPage(deezerArtistId, offset, 100, offset === 0 ? 3500 : 4000);
    if (page.failed) {
      // A discography Deezer did not answer must not be stored as complete: Ether records the
      // expansion as failed and tries again after its cooldown instead of keeping a partial list.
      throw new Error(`artist ${deezerArtistId} catalogue unavailable for the discography`);
    }
    const seed = this.cache.get<CuratedSeedPlan>("curated:seed:v2");
    const seedEntry = seed?.artists.find((a) => a.deezerId === deezerArtistId);

    // Resolve artist metadata from KV cache first; only make an extra HTTP call on page 1 if budget allows.
    let dzArtist = this.dz.getCachedArtist(deezerArtistId);
    if (!dzArtist && !seedEntry && offset === 0 && this.env.now() - startMs < 750) {
      dzArtist = this.dz.getArtist(deezerArtistId, 450);
    }

    // Only a real name refreshes the stored artist: a placeholder would overwrite the name a
    // playlist, search or chart already stored when Deezer's artist lookup misses its budget.
    const knownName = dzArtist?.name || seedEntry?.name || page.data.find((a) => a.artist?.name)?.artist?.name || "";
    const artistName = knownName || `Artist ${deezerArtistId}`;

    // Infer canonical genres from seed + discography genre_ids.
    const inferredGenres: string[] = [...(seedEntry?.genres || [])];
    for (const al of page.data) {
      if (al.genre_id && DEEZER_GENRE_ID_TO_NAME[al.genre_id]) {
        inferredGenres.push(DEEZER_GENRE_ID_TO_NAME[al.genre_id]);
      }
    }
    const genres = uniqueStrings(inferredGenres);
    if (genres.length === 0) genres.push("Pop");

    // Track base keys across pages for mega-discography artists (>100 releases).
    const seenKeysCacheKey = `exp:artist:keys:${deezerArtistId}`;
    const priorList = offset > 0 ? this.cache.get<string[]>(seenKeysCacheKey) || [] : [];
    const priorKeys = new Set<string>(priorList);
    const deduped = deduplicateDiscographyAlbums(page.data, artistName, priorKeys);

    const items: KindItem[] = [];
    const seenIds = new Set<string>();
    const add = (it: KindItem) => {
      if (it && it.id && !seenIds.has(it.id)) {
        seenIds.add(it.id);
        items.push(it);
      }
    };

    // On page 1, include the refreshed artist container metadata + curated video concerts.
    if (offset === 0) {
      let latestSec = seedEntry?.latestReleaseSec || 0;
      let latestYear = seedEntry?.latestYear || 0;
      for (const al of deduped) {
        const parsed = parseReleaseDate(al.release_date);
        if (parsed.unixSec > latestSec) {
          latestSec = parsed.unixSec;
          latestYear = parsed.year;
        }
      }
      if (seedEntry) {
        add(
          this.buildArtistItem({
            ...seedEntry,
            name: dzArtist?.name || seedEntry.name,
            pictureXL: dzArtist?.picture_xl || seedEntry.pictureXL,
            pictureBig: dzArtist?.picture_big || seedEntry.pictureBig,
            fans: dzArtist?.nb_fan || seedEntry.fans,
            genres,
            latestReleaseSec: latestSec || seedEntry.latestReleaseSec,
            latestYear: latestYear || seedEntry.latestYear,
          })
        );
      } else if (knownName) {
        add(
          this.buildArtistItem({
            deezerId: deezerArtistId,
            name: artistName,
            pictureXL: dzArtist?.picture_xl || "",
            pictureBig: dzArtist?.picture_big || dzArtist?.picture_medium || "",
            fans: dzArtist?.nb_fan || 0,
            nbAlbum: 0,
            genres,
            curation: [],
            chartAlbumIds: [],
            newReleaseAlbumIds: [],
            classic: false,
            era: decadeOfYear(latestYear || 2024),
            chartBonus: 0,
            latestReleaseSec: latestSec,
            latestYear,
          })
        );
      }

      const concerts = getCuratedConcertsForArtist(deezerArtistId);
      for (let ci = 0; ci < concerts.length; ci++) {
        add(buildConcertItem(concerts[ci], ci + 1));
      }
    }

    for (const al of deduped) {
      priorKeys.add(discographyBaseKey(al.title));
      // Preserve full hydrated metadata if this album was already expanded earlier.
      const cachedFull = this.cache.get<CanonicalAlbum>(`album_v2:${albumExternalId(al.id)}`);
      if (cachedFull && cachedFull.tracks.length > 0) {
        const fullItem = this.buildAlbumItem(cachedFull, seedEntry?.chartBonus || 0);
        fullItem.parentId = artistExternalId(deezerArtistId);
        add(fullItem);
      } else {
        add(
          this.buildAlbumSummaryItem(al, {
            deezerId: deezerArtistId,
            name: artistName,
            genres,
            classic: seedEntry?.classic,
            chartBonus: seedEntry?.chartBonus,
          })
        );
      }
    }

    // Record expanded album -> artist parent overrides in one bounded KV map so clicking
    // a collab/split album from an artist page never re-parents it away from that artist.
    if (deduped.length > 0) {
      const overrides: Array<[number, number]> = [];
      for (const al of deduped) {
        if (al.artist?.id && al.artist.id === deezerArtistId) continue;
        overrides.push([al.id, deezerArtistId]);
      }
      this.recordAlbumParentOverrides(overrides);
    }

    const nextOffset = offset + 100;
    const hasMore = page.hasNext && nextOffset < 400 && page.data.length > 0;
    if (hasMore) {
      this.cache.set(seenKeysCacheKey, Array.from(priorKeys), 10 * 60 * 1000);
    } else if (offset > 0) {
      this.cache.delete(seenKeysCacheKey);
    }

    return {
      items,
      cursor: hasMore ? String(nextOffset) : "",
    };
  }

  private recordAlbumParentOverrides(pairs: Array<[number, number]>): void {
    if (!pairs.length) return;
    const parentMap = this.cache.get<Record<string, number>>("exp:alb_parent:v1") || {};
    let changed = false;
    for (const [albumId, artistId] of pairs) {
      if (!albumId || !artistId) continue;
      const key = String(albumId);
      if (parentMap[key] !== artistId) {
        parentMap[key] = artistId;
        changed = true;
      }
    }
    if (!changed) return;
    const keys = Object.keys(parentMap);
    if (keys.length > 500) {
      for (const oldKey of keys.slice(0, keys.length - 500)) {
        delete parentMap[oldKey];
      }
    }
    this.cache.set("exp:alb_parent:v1", parentMap, 7 * DAY_MS);
  }

  /**
   * On-demand Album container expansion: fetches the album's full metadata and complete
   * tracklist in 1 Deezer call (2 for 26+ track / multi-disc albums), well inside 1.8s.
   */
  private expandAlbum(parentId: string, cursor?: string): KindExpandResponse {
    if (cursor) return { items: [], cursor: "" };
    const deezerAlbumId = parseNumericId(parentId, "al-");
    if (!deezerAlbumId) return { items: [], cursor: "" };

    const canonical = this.loadCanonicalAlbum(deezerAlbumId, {
      allowMusicBrainz: false,
      requireTrackDetails: false,
      timeoutMs: 1150,
    });
    if (!canonical) throw new Error(`Album ${deezerAlbumId}: catalogue unavailable`);

    const albumItem = this.buildAlbumItem(canonical);
    const parentMap = this.cache.get<Record<string, number>>("exp:alb_parent:v1");
    const preferredArtistId = parentMap?.[String(deezerAlbumId)];
    if (preferredArtistId && preferredArtistId > 0) {
      albumItem.parentId = artistExternalId(preferredArtistId);
    }
    const trackItems = this.buildTrackItems(canonical);
    return {
      items: [albumItem, ...trackItems],
      cursor: "",
    };
  }

  /**
   * POST /ether/v1/kinds/music/expand
   * On-demand expansion for:
   * 1. Containers (artist -> full discography + concerts, album -> full metadata + tracks)
   * 2. Facets (Genre, Era/Decade, Featured Artist)
   */
  expand(req: KindExpandRequest): KindExpandResponse {
    const parentId = String(req.parentId || "").trim();
    const level = String(req.level || "").trim();
    const cursor = req.cursor ? String(req.cursor).trim() : "";

    if (parentId) {
      if (level === "artist" || (!level && parentId.startsWith("ar-"))) {
        return this.expandArtist(parentId, cursor);
      }
      if (level === "album" || (!level && parentId.startsWith("al-"))) {
        return this.expandAlbum(parentId, cursor);
      }
      return { items: [], cursor: "" };
    }

    const facet = String(req.facet || "").trim();
    const value = String(req.value || "").trim();
    const pageIdx = Math.max(0, Number(cursor || 0) || 0);
    if (!facet || !value) return { items: [] };
    if (!Number.isInteger(pageIdx)) return { items: [] };

    const items: KindItem[] = [];
    const seen = new Set<string>();
    const add = (it: KindItem) => {
      if (!seen.has(it.id)) {
        seen.add(it.id);
        items.push(it);
      }
    };

    if (facet === "genres") {
      if (pageIdx >= 12) return { items: [] };
      const genreId = GENRE_TO_DEEZER_ID[value];
      const tracks = genreId ? this.dz.getGenreChartTracks(genreId, 20) : this.dz.searchTracks(value, 15, 2500);
      const artistAlbums = new Map<number, { name: string; albumIds: number[] }>();
      for (const tr of tracks) {
        if (!tr.artist?.id || !tr.album?.id) continue;
        let rec = artistAlbums.get(tr.artist.id);
        if (!rec) {
          rec = { name: tr.artist.name, albumIds: [] };
          artistAlbums.set(tr.artist.id, rec);
        }
        if (!rec.albumIds.includes(tr.album.id) && rec.albumIds.length < 2) {
          rec.albumIds.push(tr.album.id);
        }
      }
      // Keep an artist and its albums together so Ether can commit each page
      // independently, with no catalog transaction across HTTP requests.
      const entries = [...artistAlbums.entries()].slice(0, 12);
      const entry = entries[pageIdx];
      if (!entry) return { items: [] };
      const [aid, info] = entry;
      const fullArtist = this.dz.getArtist(aid, 400);
      add(
        this.buildArtistItem({
          deezerId: aid,
          name: fullArtist?.name || info.name,
          pictureXL: fullArtist?.picture_xl || "",
          pictureBig: fullArtist?.picture_big || "",
          fans: fullArtist?.nb_fan || 0,
          nbAlbum: fullArtist?.nb_album || 0,
          genres: [value],
          curation: [],
          chartAlbumIds: info.albumIds,
          newReleaseAlbumIds: [],
          classic: false,
          era: "2020s",
          chartBonus: 0.3,
          latestReleaseSec: 0,
          latestYear: 0,
        }),
      );
      for (const alId of info.albumIds) {
        const canonical = this.loadCanonicalAlbum(alId, {
          artistGenres: [value],
          allowMusicBrainz: false,
          timeoutMs: 1100,
        });
        if (!canonical) continue;
        const albItem = this.buildAlbumItem(canonical);
        albItem.parentId = artistExternalId(aid);
        add(albItem);
        for (const trItem of this.buildTrackItems(canonical)) add(trItem);
      }
      this.recordStubsFromItems(items);
      return { items, cursor: pageIdx + 1 < entries.length ? String(pageIdx + 1) : "" };
    }

    if (facet === "decade") {
      const queries = (DECADE_QUERIES[value] || [value]).slice(0, 4);
      const query = queries[pageIdx];
      if (query === undefined) return { items: [] };
      const found = this.search(query, 25);
      for (const it of found.items) add(it);
      this.recordStubsFromItems(items);
      return { items, cursor: pageIdx + 1 < queries.length ? String(pageIdx + 1) : "" };
    }

    if (facet === "featuredArtists" && pageIdx === 0) {
      const found = this.search(value, 30);
      for (const it of found.items) add(it);
      this.recordStubsFromItems(items);
      return { items };
    }

    return { items };
  }

  /** The Deezer artist a stored item belongs to (an artist, an album or a track). */
  private seedArtistId(item: { id?: string; level?: string; hints?: Record<string, unknown> }): number {
    const id = String(item?.id || "");
    if (id.startsWith("ar-")) return parseNumericId(id, "ar-");
    const hinted = Number(item?.hints?.deezerArtistId || 0);
    return Number.isInteger(hinted) && hinted > 0 ? hinted : 0;
  }

  /** A minimal artist item, or the curated one when the artist is curated. */
  private artistItemFor(deezerId: number, name: string): KindItem {
    // A viewer's exact search must not build the whole curated seed on a cold cache.
    const seed = this.seedPeekOnly
      ? this.cache.get<CuratedSeedPlan>(this.seedKey())
      : this.getCuratedSeed(false);
    const curated = seed?.artists.find((a) => a.deezerId === deezerId);
    if (curated) return this.buildArtistItem(curated);
    const cached = this.dz.getCachedArtist(deezerId);
    return this.buildArtistItem({
      deezerId,
      name: cached?.name || name,
      pictureXL: cached?.picture_xl || "",
      pictureBig: cached?.picture_big || cached?.picture_medium || "",
      fans: cached?.nb_fan || 0,
      nbAlbum: 0,
      genres: [],
      curation: [],
      chartAlbumIds: [],
      newReleaseAlbumIds: [],
      classic: false,
      era: "2020s",
      chartBonus: 0,
      latestReleaseSec: 0,
      latestYear: 0,
    });
  }

  /** The editorial playlists the library offers: Deezer's worldwide chart playlists. */
  private playlistPicks(): Array<{ id: number }> {
    return this.dz.getChartPlaylists(0, PLAYLIST_PICKS).filter((p) => p && p.id);
  }

  /** A playlist's tracks as stored items: the canonical album and its tracks when cached, else
   * the album and track as the playlist describes them (the album is filled in when opened). */
  private playlistTrackItems(tr: DeezerTrack, artists: Set<number>, albums: Set<number>, out: KindItem[]): string | null {
    const albumId = tr.album?.id;
    const artistId = tr.artist?.id;
    if (!tr.id || !albumId || !artistId) return null;
    const canonical = this.cache.get<CanonicalAlbum>(`album_v2:${albumExternalId(albumId)}`);
    const parentArtist = canonical?.deezerArtistId || artistId;
    if (!artists.has(parentArtist)) {
      artists.add(parentArtist);
      out.push(this.artistItemFor(parentArtist, canonical?.artistName || tr.artist?.name || ""));
    }
    if (canonical && canonical.tracks.some((t) => t.id === trackExternalId(tr.id))) {
      if (!albums.has(albumId)) {
        albums.add(albumId);
        out.push(this.buildAlbumItem(canonical), ...this.buildTrackItems(canonical));
      }
      return trackExternalId(tr.id);
    }
    if (!albums.has(albumId)) {
      albums.add(albumId);
      const art = makeArt(tr.album?.cover_xl, tr.album?.cover_big);
      out.push({
        id: albumExternalId(albumId),
        level: "album",
        parentId: artistExternalId(parentArtist),
        title: tr.album?.title || tr.title,
        art,
        fields: { artistName: tr.artist?.name || "", albumTitle: tr.album?.title || "" },
        hints: { albumId: albumExternalId(albumId), deezerAlbumId: albumId, deezerArtistId: parentArtist, artistName: tr.artist?.name || "", albumTitle: tr.album?.title || "" },
      });
    }
    out.push({
      id: trackExternalId(tr.id),
      level: "track",
      parentId: albumExternalId(albumId),
      title: tr.title,
      playable: true,
      art: makeArt(tr.album?.cover_xl, tr.album?.cover_big),
      fields: { artistName: tr.artist?.name || "", albumTitle: tr.album?.title || "", duration: tr.duration, explicit: Boolean(tr.explicit_lyrics) },
      recording: recordingOf(tr.isrc),
      hints: {
        albumId: albumExternalId(albumId), deezerAlbumId: albumId, deezerTrackId: tr.id, deezerArtistId: parentArtist,
        artistName: tr.album ? tr.artist?.name || "" : "", trackArtistName: tr.artist?.name || "", albumTitle: tr.album?.title || "",
        durationSec: tr.duration, isrc: tr.isrc,
      },
    });
    return trackExternalId(tr.id);
  }

  /**
   * Browse the playlist level: one editorial playlist per page, its tracks first (with the albums
   * and artists they need) and the playlist with its members last. Cursor: the playlist's place.
   */
  private browsePlaylists(cursor: string): KindPage {
    const picks = this.playlistPicks();
    const at = Math.max(0, Number(cursor || 0) || 0);
    const pick = picks[at];
    if (!pick) return { items: [] };
    const next = at + 1 < picks.length ? String(at + 1) : undefined;
    return { items: this.playlistItems(pick.id), nextCursor: next };
  }

  /** One chart playlist as stored items: its tracks (with their albums and artists) first,
   * then the playlist itself listing them as members. */
  private playlistItems(id: number, timeoutMs = 4000): KindItem[] {
    const playlist = this.dz.getPlaylist(id, timeoutMs);
    if (!playlist || playlist.tracks.length === 0) return [];
    const out: KindItem[] = [];
    const members: string[] = [];
    const artists = new Set<number>();
    const albums = new Set<number>();
    for (const tr of playlist.tracks.slice(0, PLAYLIST_MEMBERS)) {
      const id = this.playlistTrackItems(tr, artists, albums, out);
      if (id && !members.includes(id)) members.push(id);
    }
    const by = playlist.user?.name ? playlist.user.name.replace(/\s*-\s*Deezer\s+/i, " · ") : "";
    out.push({
      id: `pl-${playlist.id}`,
      level: "playlist",
      title: playlist.title,
      summary: [playlist.description, by].filter(Boolean).join(" · ") || `${members.length} songs`,
      rating: popularityToRating(playlist.fans || 0, 0),
      art: makeArt(playlist.picture_xl, playlist.picture_big),
      childCount: members.length,
      leafCount: members.length,
      fields: { curation: ["Editorial Playlist"], popularity: playlist.fans || 0 },
      members,
    } as KindItem);
    return out;
  }

  /** Chart playlists once per change bucket (charts move; a plugin upgrade mid-bucket still
   * brings them in without a full walk), within the time left of this /changes call. */
  private refreshPlaylists(bucket: string, budgetMs: number, push: (it: KindItem) => void): void {
    if (budgetMs <= 0 || this.cache.get<string>(PLAYLISTS_BUCKET_KEY) === bucket) return;
    const startMs = this.env.now();
    try {
      for (const pick of this.playlistPicks()) {
        if (this.env.now() - startMs > budgetMs) return;
        for (const it of this.playlistItems(pick.id)) push(it);
      }
    } catch (err) {
      rethrowHostFault(err);
      return;
    }
    this.cache.set(PLAYLISTS_BUCKET_KEY, bucket, 12 * HOUR_MS);
  }

  /**
   * POST /ether/v1/kinds/music/import
   * A Deezer playlist or album link (keyless API, with ISRCs) as a track list. 404 for anything else.
   */
  importLink(url: string): { status: number; body?: unknown } {
    const link = String(url || "").trim();
    const dz = link.match(/^https?:\/\/(?:www\.)?deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(playlist|album)\/(\d+)/i);
    if (dz) {
      const id = Number(dz[2]);
      return dz[1].toLowerCase() === "playlist" ? this.importDeezerPlaylist(id) : this.importDeezerAlbum(id);
    }
    return { status: 404 };
  }

  private importDeezerPlaylist(id: number): { status: number; body?: unknown } {
    const pl = this.dz.getPlaylist(id, 4000);
    if (!pl) return { status: 404 };
    const tracks: ImportTrack[] = [];
    const startMs = this.env.now();
    for (let index = 0; tracks.length < IMPORT_MAX_TRACKS && this.env.now() - startMs < 7000; index += 100) {
      const page = this.dz.getPlaylistTracksPage(id, index, 100, 3000);
      for (const t of page.tracks) tracks.push(importTrackOf(t));
      if (page.tracks.length < 100 || index + 100 >= page.total) break;
    }
    const kept = tracks.slice(0, IMPORT_MAX_TRACKS);
    const total = Number(pl.nb_tracks) || 0;
    return { status: 200, body: { name: pl.title, description: pl.description || undefined, tracks: kept, total: total || undefined, truncated: total > kept.length || undefined } };
  }

  private importDeezerAlbum(id: number): { status: number; body?: unknown } {
    const album = this.dz.getAlbum(id, 4000);
    if (!album) return { status: 404 };
    const tracks = this.dz.getAlbumTracks(id, 200, 4000).map((t) => importTrackOf({ ...t, album: { id, title: album.title } as DeezerTrack["album"] }));
    return { status: 200, body: { name: album.title, tracks } };
  }

  /**
   * POST /ether/v1/kinds/music/identify
   * Finds the stored-to-be items for imported tracks: by ISRC first (Deezer /track/isrc:), then by
   * artist and title with a duration check. Several releases fitting equally come back as
   * candidates. Tracks not reached within the time budget are left out (Ether asks again).
   */
  identify(req: { tracks?: ImportTrack[] }): { items: KindItem[]; matches: Array<{ index: number; id?: string; by?: string; candidates?: string[] }> } {
    const tracks = Array.isArray(req.tracks) ? req.tracks.slice(0, 50) : [];
    const items: KindItem[] = [];
    const artists = new Set<number>();
    const albums = new Set<number>();
    const matches: Array<{ index: number; id?: string; by?: string; candidates?: string[] }> = [];
    const startMs = this.env.now();
    for (let index = 0; index < tracks.length; index++) {
      if (this.env.now() - startMs > IDENTIFY_BUDGET_MS) break;
      const t = tracks[index];
      try {
        if (t.isrc) {
          const hit = this.dz.getTrackByIsrc(t.isrc);
          if (hit) {
            const id = this.playlistTrackItems(hit, artists, albums, items);
            if (id) {
              matches.push({ index, id, by: "isrc" });
              continue;
            }
          }
        }
        const found = this.findTrackByTitle(t);
        if (found.length === 1) {
          const id = this.playlistTrackItems(found[0], artists, albums, items);
          matches.push(id ? { index, id, by: "title" } : { index });
        } else if (found.length > 1) {
          const candidates = found.map((f) => this.playlistTrackItems(f, artists, albums, items)).filter((x): x is string => Boolean(x));
          matches.push({ index, candidates });
        } else {
          matches.push({ index });
        }
      } catch (err) {
        rethrowHostFault(err);
        break; // rate-limited: leave the rest for the next ask
      }
    }
    return { items, matches };
  }

  /**
   * Deezer tracks matching an imported track's artist and title (duration within 3 s when known),
   * best first. One when a single release clearly fits; several when distinct releases fit equally.
   * Deezer's fielded search misses some plain titles ("Yellow" by Coldplay), so a plain query
   * follows when it finds nothing.
   */
  private findTrackByTitle(t: ImportTrack): DeezerTrack[] {
    const title = baseTitle(stripFeaturing(String(t.title || "")).trim());
    if (!title) return [];
    const artist = String(t.artist || "").trim();
    const queries = artist
      ? [`artist:"${artist.replace(/"/g, "")}" track:"${title.replace(/"/g, "")}"`, `${artist} ${title}`]
      : [title];
    for (const q of queries) {
      const picked = pickImportTrack(t, title, artist, this.dz.searchTracks(q, 15, 2500));
      if (picked.length) return picked;
    }
    return [];
  }

  /**
   * POST /ether/v1/kinds/music/related
   * similar: artists fans of this one also like (Deezer related artists).
   * continuation: a radio of tracks by and like the seed's artist (Deezer artist radio),
   * with the albums and artists they need, in radio order.
   */
  related(req: { item?: any; purpose?: string; limit?: number }): { label?: string; items: KindItem[]; order?: string[] } {
    const item = req.item || {};
    const artistId = this.seedArtistId(item);
    if (!artistId) return { items: [] };
    const limit = Math.max(1, Math.min(50, Number(req.limit) || 20));
    if (req.purpose === "similar") {
      const related = this.dz.getArtistRelated(artistId, Math.min(limit, 20));
      const items = related
        .filter((a) => a && a.id && a.name)
        .map((a) => {
          const built = this.artistItemFor(a.id, a.name);
          if ((!built.art || built.art.length === 0) && (a.picture_xl || a.picture_big)) {
            built.art = makeArt(a.picture_xl, a.picture_big);
          }
          return built;
        });
      return { label: "Fans also like", items };
    }
    if (req.purpose !== "continuation") return { items: [] };

    const startMs = this.env.now();
    const radio = this.dz.getArtistRadio(artistId, 40, 3500);
    const seedTrack = String(item.id || "");
    const out: KindItem[] = [];
    const order: string[] = [];
    const albums = new Map<number, ReturnType<MusicCatalog["loadCanonicalAlbum"]>>();
    const artists = new Set<number>();
    for (const tr of radio) {
      if (order.length >= limit || this.env.now() - startMs > 6500) break;
      const albumId = tr?.album?.id;
      if (!tr?.id || !albumId || trackExternalId(tr.id) === seedTrack) continue;
      if (!albums.has(albumId)) {
        if (albums.size >= 12) continue;
        let canonical = null;
        try {
          canonical = this.loadCanonicalAlbum(albumId, { allowMusicBrainz: false, timeoutMs: 1500 });
        } catch (err) {
          rethrowHostFault(err);
          if (err instanceof RateLimitError) break;
        }
        albums.set(albumId, canonical);
        if (canonical) {
          if (!artists.has(canonical.deezerArtistId)) {
            artists.add(canonical.deezerArtistId);
            out.push(this.artistItemFor(canonical.deezerArtistId, canonical.artistName));
          }
          out.push(this.buildAlbumItem(canonical));
          out.push(...this.buildTrackItems(canonical));
        }
      }
      const canonical = albums.get(albumId);
      const id = trackExternalId(tr.id);
      if (canonical && canonical.tracks.some((t) => t.id === id)) order.push(id);
    }
    return { items: out, order };
  }

  /**
   * The items a search for one exact reference returns, parents before children: an artist;
   * an album with its artist and tracks; a track with its artist and album (the track right
   * after its album, then the album's other tracks); a playlist with its tracks, their albums
   * and artists, and the playlist last. Empty when Deezer does not know the id.
   */
  exactItems(ref: MusicReference): KindItem[] {
    this.seedPeekOnly = true;
    try {
      if (ref.level === "artist" || ref.level === "concert") {
        const item = this.getItem(ref.id, 1500);
        return item ? [item] : [];
      }
      if (ref.level === "album") {
        const canonical = this.loadCanonicalAlbum(parseNumericId(ref.id, "al-"), { allowMusicBrainz: false, timeoutMs: 1500 });
        if (!canonical) return [];
        return [
          this.artistItemFor(canonical.deezerArtistId, canonical.artistName),
          this.buildAlbumItem(canonical),
          ...this.buildTrackItems(canonical),
        ];
      }
      if (ref.level === "track") {
        return this.trackWithContext(parseNumericId(ref.id, "tr-"), 1500);
      }
      return this.playlistItems(parseNumericId(ref.id, "pl-"), 2500);
    } catch (err) {
      rethrowHostFault(err);
      if (err instanceof RateLimitError) return [];
      throw err;
    } finally {
      this.seedPeekOnly = false;
    }
  }

  /**
   * Resolves an ISRC, a barcode, a MusicBrainz id or artist/album/track names to the one
   * Deezer artist, album or track it names, as exactItems returns it. One MusicBrainz request
   * at most, then one to three Deezer requests, each bounded.
   */
  lookupItems(lookup: Exclude<MusicLookup, { by: "text" }>): { items: KindItem[]; fallbackText?: string } {
    try {
      switch (lookup.by) {
        case "isrc": {
          const tr = this.dz.getTrackByIsrc(lookup.code, 1500);
          return { items: tr ? this.exactItems({ level: "track", id: trackExternalId(tr.id), isLink: false }) : [] };
        }
        case "upc":
          return { items: this.albumByUpc(lookup.code) };
        case "names":
          return {
            items: this.itemsByNames(lookup.artist, lookup.album, lookup.track),
            fallbackText: [lookup.artist, lookup.album || lookup.track || ""].join(" ").trim(),
          };
        case "mbid": {
          const res = this.mb.lookupEntity(lookup.entity, lookup.mbid, 1500);
          if (res.status !== "ok") return { items: [] };
          const e = res.value;
          const fallbackText = [e.artistName || "", e.name].join(" ").trim();
          if (e.entity === "artist") return { items: this.itemsByNames(e.name), fallbackText };
          if (e.entity === "recording") {
            for (const isrc of e.isrcs || []) {
              const tr = this.dz.getTrackByIsrc(isrc, 1200);
              if (tr) return { items: this.exactItems({ level: "track", id: trackExternalId(tr.id), isLink: false }) };
            }
            return { items: e.artistName ? this.itemsByNames(e.artistName, undefined, e.name) : [], fallbackText };
          }
          if (e.entity === "release" && e.barcode) {
            const byUpc = this.albumByUpc(e.barcode);
            if (byUpc.length > 0) return { items: byUpc };
          }
          return { items: e.artistName ? this.itemsByNames(e.artistName, e.name) : [], fallbackText };
        }
      }
    } catch (err) {
      rethrowHostFault(err);
      if (err instanceof RateLimitError) return { items: [] };
      throw err;
    }
    return { items: [] };
  }

  private albumByUpc(code: string): KindItem[] {
    const id = this.dz.getAlbumIdByUpc(code, 1500);
    return id ? this.exactItems({ level: "album", id: `al-${id}`, isLink: false }) : [];
  }

  /**
   * The Deezer artist, album or track whose names match exactly (ignoring case, accents and
   * edition suffixes such as "(Remastered)"), using Deezer's artist:/album:/track: search.
   */
  private itemsByNames(artist: string, album?: string, track?: string): KindItem[] {
    const same = (a: string, b: string) => normalizeText(a) === normalizeText(b);
    const esc = (s: string) => s.replace(/["\\]/g, " ").trim();
    // Deezer applies the artist: filter itself, and may name the artist in another script
    // (e.g. Arabic) depending on where the request comes from; prefer candidates whose artist
    // name matches, else trust the filter.
    const byArtist = <T extends { artist?: { name?: string } }>(hits: T[]): T[] => {
      const named = hits.filter((h) => h.artist?.name && same(h.artist.name, artist));
      return named.length > 0 ? named : hits;
    };
    // Exact title first, then the title without an edition suffix, then a near match.
    const pickTitle = <T extends { title?: string }>(hits: T[], want: string, prefer?: (h: T) => boolean): T | undefined => {
      const tiers = [
        hits.filter((h) => same(h.title || "", want)),
        hits.filter((h) => same(stripEditionSuffix(h.title || ""), stripEditionSuffix(want))),
        hits.filter((h) => textSimilarity(h.title || "", want) >= 0.85),
      ];
      for (const tier of tiers) {
        if (tier.length === 0) continue;
        return (prefer && tier.find(prefer)) || tier[0];
      }
      return undefined;
    };
    if (track) {
      const hits = this.dz.searchTracks(`artist:"${esc(artist)}" track:"${esc(track)}"`, 10, 1500).filter((t) => t?.id);
      const hit = pickTitle(byArtist(hits), track);
      return hit ? this.exactItems({ level: "track", id: trackExternalId(hit.id), isLink: false }) : [];
    }
    if (album) {
      const hits = this.dz.searchAlbums(`artist:"${esc(artist)}" album:"${esc(album)}"`, 10, 1500).filter((a) => a?.id);
      const hit = pickTitle(byArtist(hits), album, (a) => classifyReleaseType(a.record_type, a.title) === "album");
      return hit ? this.exactItems({ level: "album", id: `al-${hit.id}`, isLink: false }) : [];
    }
    const hits = this.dz.searchArtists(artist, 8, 1500).filter((a) => a?.id && a.name && same(a.name, artist));
    hits.sort((a, b) => (b.nb_fan || 0) - (a.nb_fan || 0));
    return hits[0] ? this.exactItems({ level: "artist", id: artistExternalId(hits[0].id), isLink: false }) : [];
  }

  /** A track as stored items: its artist, its album, the track, then the album's other tracks.
   * Falls back to the album and track as Deezer's track record describes them. */
  private trackWithContext(trackId: number, timeoutMs: number): KindItem[] {
    const tr = this.dz.getTrack(trackId, timeoutMs);
    if (!tr || !tr.album?.id || !tr.artist?.id) return [];
    const extId = trackExternalId(tr.id);
    const canonical = this.loadCanonicalAlbum(tr.album.id, { allowMusicBrainz: false, timeoutMs });
    if (canonical) {
      const tracks = this.buildTrackItems(canonical);
      const hit = tracks.find((t) => t.id === extId);
      if (hit) {
        return [
          this.artistItemFor(canonical.deezerArtistId, canonical.artistName),
          this.buildAlbumItem(canonical),
          hit,
          ...tracks.filter((t) => t !== hit),
        ];
      }
    }
    const out: KindItem[] = [];
    this.playlistTrackItems(tr, new Set<number>(), new Set<number>(), out);
    return out;
  }

  /**
   * GET /ether/v1/kinds/music/items/:id
   * Directly fetches any artist, album, track, playlist, or concert item by external ID.
   */
  getItem(externalId: string, timeoutMs = 4000): KindItem | null {
    const arId = parseNumericId(externalId, "ar-");
    if (arId) {
      const ar = this.dz.getArtist(arId, timeoutMs);
      if (!ar) return null;
      return this.buildArtistItem({
        deezerId: ar.id,
        name: ar.name,
        pictureXL: ar.picture_xl || "",
        pictureBig: ar.picture_big || ar.picture_medium || "",
        fans: ar.nb_fan || 0,
        nbAlbum: ar.nb_album || 0,
        genres: [],
        curation: [],
        chartAlbumIds: [],
        newReleaseAlbumIds: [],
        classic: false,
        era: "2020s",
        chartBonus: 0,
        latestReleaseSec: 0,
        latestYear: 0,
      });
    }

    const alId = parseNumericId(externalId, "al-");
    if (alId) {
      const canonical = this.loadCanonicalAlbum(alId, { allowMusicBrainz: true });
      return canonical ? this.buildAlbumItem(canonical) : null;
    }

    const trId = parseNumericId(externalId, "tr-");
    if (trId) {
      return this.trackWithContext(trId, timeoutMs).find((it) => it.id === externalId) || null;
    }

    const plId = parseNumericId(externalId, "pl-");
    if (plId) {
      return this.playlistItems(plId, timeoutMs).find((it) => it.id === externalId) || null;
    }

    if (externalId.startsWith("co-")) {
      const curated = getCuratedConcertById(externalId) || this.cache.get<CuratedConcert>(`concert_meta_v1:${externalId}`);
      if (curated) {
        return buildConcertItem(curated);
      }
    }

    return null;
  }
}

/** A version tag naming another recording than the studio original. */
const OTHER_TAKE = /\b(live|demo|sessions?|rough|outtakes?|remix|mix|edit|instrumental|acoustic|karaoke|commentary|rehearsal|unplugged|a ?cappella|sped up|slowed)\b/i;
/** Album titles of compilations, which reissue songs from their original albums. */
const COMPILATION = /\b(greatest hits|best of|the best|hits|collection|essentials?|anthology|gold|singles|definitive)\b/i;
/** Edition suffixes on an album title: "Rumours (Super Deluxe)" is Rumours. */
const EDITION = /\s*[([][^)\]]*(deluxe|edition|remaster|anniversary|expanded|bonus|version)[^)\]]*[)\]]\s*$/i;

/** A trailing version tag on a source title: "Landslide (Live)", "Dreams - 2004 Remaster". */
const SOURCE_VERSION = /\s*(?:[([]([^)\]]*)[)\]]|\s-\s(.*))$/;

/** The song title without trailing version tags; the tags still choose the take. */
export function baseTitle(title: string): string {
  let out = title.trim();
  for (let m = SOURCE_VERSION.exec(out); m; m = SOURCE_VERSION.exec(out)) {
    const tag = m[1] ?? m[2] ?? "";
    if (!OTHER_TAKE.test(tag) && !/remaster|version|edition|mono|stereo/i.test(tag)) break;
    const next = out.slice(0, m.index).trim();
    if (!next) break;
    out = next;
  }
  return out;
}

function versionOf(tr: DeezerTrack): string {
  if (tr.title_version) return tr.title_version;
  const short = tr.title_short || "";
  return short && tr.title.startsWith(short) ? tr.title.slice(short.length) : "";
}

/**
 * The Deezer releases fitting an imported track, best first: one when it clearly fits, several
 * when distinct releases fit equally. The source's album picks among versions (an exact album beats
 * a deluxe edition of it); a live take, demo, remix or edit loses unless the source names one;
 * compilations give way to original albums; then the release most listeners play, when it leads.
 */
export function pickImportTrack(t: ImportTrack, title: string, artist: string, results: DeezerTrack[]): DeezerTrack[] {
  const album = String(t.album || "").trim();
  const full = stripFeaturing(String(t.title || "")).trim();
  const sourceTake = OTHER_TAKE.exec(full.slice(baseTitle(full).length))?.[1]?.toLowerCase();
  const scored = results
    .map((tr) => {
      const tSim = textSimilarity(title, stripFeaturing(tr.title_short || tr.title || ""));
      const aSim = artist ? textSimilarity(artist, tr.artist?.name || "") : 1;
      const durOk = !t.durationSec || !tr.duration || Math.abs(tr.duration - t.durationSec) <= 3;
      let score = tSim * 0.6 + aSim * 0.4;
      const albumTitle = tr.album?.title || "";
      if (album && albumTitle) {
        if (normalizeText(album) === normalizeText(albumTitle)) score += 0.3;
        else if (textSimilarity(album.replace(EDITION, ""), albumTitle.replace(EDITION, "")) >= 0.9) score += 0.25;
      }
      const take = OTHER_TAKE.exec(versionOf(tr))?.[1]?.toLowerCase();
      if (take && take !== sourceTake) score -= 0.3;
      if (COMPILATION.test(albumTitle) && !(album && COMPILATION.test(album))) score -= 0.05;
      return { tr, score, ok: tSim >= 0.85 && aSim >= 0.75 && durOk };
    })
    .filter((x) => x.ok)
    .sort((a, b) => b.score - a.score || (b.tr.rank || 0) - (a.tr.rank || 0));
  if (scored.length === 0) return [];
  const best = scored[0].score;
  const tied = scored.filter((x) => best - x.score < 0.02);
  // The same recording on several albums: one when they share an ISRC (it is one song).
  const isrcs = new Set(tied.map((x) => x.tr.isrc || `id:${x.tr.id}`));
  if (tied.length === 1 || isrcs.size === 1) return [tied[0].tr];
  const lead = tied[0].tr.rank || 0;
  if (lead > 0 && lead >= (tied[1].tr.rank || 0) * 1.2) return [tied[0].tr];
  return tied.slice(0, 8).map((x) => x.tr);
}
