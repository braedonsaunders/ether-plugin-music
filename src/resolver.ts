import type { ReleaseSource } from "./types.ts";
import { DEFAULT_PLAYBACK_SOURCES, DEFAULT_RELEASE_SOURCES } from "./types.ts";
import type {
  CachedAlbumResolution,
  CachedConcertResolution,
  CanonicalAlbum,
  CanonicalTrack,
  HostEnv,
  KindItem,
  KindMatchRequest,
  KindMatchScore,
  KindResolveRequest,
  KindResolveResponse,
  PlayableSource,
  PluginSettings,
  QualityPreference,
  ReleaseFile,
  ReleaseType,
  SourceCandidate,
  TrackFileMapping,
  TrackHint,
  VerifiedAlbumRelease,
  VerifiedConcertRelease,
  VideoQualityPreference,
} from "./types.ts";
import { WebDAVSource, type VerifiedSceneFolder } from "./webdav.ts";
import { KVCache, HOUR_MS, rethrowHostFault } from "./kv.ts";
import { MusicCatalog, parseNumericId, albumExternalId, recordingOf } from "./catalog.ts";
import type { QobuzSource } from "./qobuz.ts";
import type { MBRecordingRelease } from "./musicbrainz.ts";
import { getCuratedConcertById, type CuratedConcert } from "./concerts.ts";
import {
  audioFormatOfPath,
  normalizedTextSimilarity,
  coreReleaseTitle,
  recordingTitleKey,
  stripJunkTitleTail,
  indexerQueryText,
  isArchivePath,
  isConcertExtraOrSamplePath,
  isRejectedConcertVideoRelease,
  isRejectedReleaseForRequest,
  coversRequestedArtist,
  hasArtistCoverPhrase,
  isVariousArtists,
  joinedArtistSpelling,
  normalizeText,
  normalizeSeriesNumbers,
  seriesNumbers,
  parseTrackFilename,
  COMPACT_DISC_TRACK,
  sharedNamePrefix,
  stripEditionSuffix,
  stripFeaturing,
  textSimilarity,
  videoFormatOfPath,
} from "./normalize.ts";

const ALBUM_CACHE_TTL_MS = 24 * HOUR_MS;
const NEGATIVE_EMPTY_CACHE_TTL_MS = 30 * 60 * 1000;
const NEGATIVE_UNMATCHED_CACHE_TTL_MS = 60 * 60 * 1000;
const NEGATIVE_RESPONSE_EMPTY_TTL_SEC = 600;
const NEGATIVE_RESPONSE_UNMATCHED_TTL_SEC = 900;
/** Answer lifetime of the empty answer given when Ether refused every known copy (see refusedCopiesAnswer). */
const HOST_REFUSED_EMPTY_TTL_SEC = 30;
const STAGE_CACHE_TTL_MS = 2 * 60 * 1000;
const SEARCH_DEDUP_WINDOW_MS = 5 * 60 * 1000;
const SEARCH_INFLIGHT_WAIT_MS = 6_000;
const SEARCH_MEMO_MAX_CANDIDATES = 25;
const RESOLVE_STEP_BUDGET_MS = 1400;
/**
 * Latest point in a /resolve slice at which a usenet_check may start. Ether kills a /resolve
 * call at 5 s; a usenet_check of a multi-volume release takes up to ~3 s, so a later check is
 * deferred to the next slice (with the release_files answer kept) instead of being killed.
 */
const USENET_CHECK_START_CUTOFF_MS = 1800;
const MAX_CACHED_RELEASES = 3;
const MAX_FILE_LIST_PROBES = 8;
// Source-plugin releases are listed last, after every Debrid and Usenet candidate, and are counted apart:
// they never take a slot from the other candidates, and are not cut when many of those exist.
const MAX_PLUGIN_PROBES = 4;
const MAX_USENET_PROBES = 5;
const USENET_LISTING_CONCURRENCY = 3;
const USENET_SEARCH_STAGGER_MS = 500;
const USENET_HEALTH_WAIT_MS = 250;
const USENET_HEALTH_POLL_MS = 750;
const MAX_USENET_CHECKS_PER_ALBUM = 4;

export function albumCacheKey(albumId: string): string {
  return `alb_rel_v11:${albumId}`;
}

function recordingPlanKey(isrc: string): string {
  return `rec_plan_v3:${isrc}`;
}

/** At most this many other releases of a song are searched for it. */
const MAX_RECORDING_RELEASES = 4;

interface RecordingPlan {
  candidates: Array<{ title: string; artistName: string; year: number; releaseType: ReleaseType; trackCount: number }>;
  idx: number;
  incomplete?: boolean;
}

/**
 * `client.host_refused`: the ids, a subset of `client.exclude`, that Ether itself refused while
 * opening them (Ether 0.3.30 and later). Absent from older hosts and from a listener's own
 * "play another version", so an empty set means the exclusion is the listener's choice.
 */
function hostRefusedIds(req: KindResolveRequest): Set<string> {
  const ids = req.client?.host_refused;
  return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id !== "") : []);
}

/** Below this much time left on the call, a resolve is Ether's same-press re-ask (it waits at most 3 s). */
const HOST_REFUSED_SHORT_BUDGET_MS = 3500;

/**
 * Milliseconds left until the `X-Ether-Deadline` header (an RFC 3339 time Ether writes on every
 * call, truncated to whole seconds so never later than the real deadline), or undefined when the
 * header is absent or unreadable.
 */
export function deadlineBudgetMs(headers: Record<string, string> | undefined, nowMs: number): number | undefined {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === "x-ether-deadline");
  const at = key ? Date.parse(String(headers[key])) : NaN;
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : undefined;
}

/**
 * The other releases worth searching for one song, best first: singles and EPs (small, fast to
 * verify), other albums and editions, soundtracks, then compilations. The song's own album and
 * repeats of one title are left out.
 */
/** A recording's verified releases, mapped onto the song asking (any album's copy of it). */
function releasesForItem(releases: VerifiedAlbumRelease[], itemId: string): VerifiedAlbumRelease[] {
  return releases.map((rel) => {
    const mapping = rel.tracks[itemId] || Object.values(rel.tracks)[0];
    return mapping ? { ...rel, tracks: { [itemId]: mapping } } : rel;
  });
}

export function pickRecordingReleases(releases: MBRecordingRelease[], ownAlbumTitle: string): RecordingPlan["candidates"] {
  const own = normalizeText(stripEditionSuffix(ownAlbumTitle || ""));
  const seen = new Set<string>();
  const rank = (r: MBRecordingRelease): number => {
    const sec = r.secondaryTypes.map((t) => t.toLowerCase());
    if (sec.includes("compilation")) return 4;
    if (sec.length > 0) return 3;
    const p = r.primaryType.toLowerCase();
    return p === "single" ? 0 : p === "ep" ? 1 : 2;
  };
  const typeOf = (r: MBRecordingRelease): ReleaseType => {
    const sec = r.secondaryTypes.map((t) => t.toLowerCase());
    if (sec.includes("compilation")) return "compilation";
    if (sec.includes("live")) return "live";
    const p = r.primaryType.toLowerCase();
    return p === "single" ? "single" : p === "ep" ? "ep" : "album";
  };
  const out: RecordingPlan["candidates"] = [];
  for (const r of [...releases].sort((a, b) => rank(a) - rank(b))) {
    if (r.secondaryTypes.some((type) => /^(live|demo|remix)$/i.test(type))) continue;
    const key = normalizeText(stripEditionSuffix(r.title));
    if (!key || key === own || seen.has(key)) continue;
    seen.add(key);
    out.push({ title: r.title, artistName: r.artistName, year: r.year, releaseType: typeOf(r), trackCount: r.trackCount });
    if (out.length >= MAX_RECORDING_RELEASES) break;
  }
  return out;
}

function albumStageKey(albumId: string): string {
  return `alb_stage_v10:${albumId}`;
}

export function concertCacheKey(concertId: string): string {
  return `concert_rel_v3:${concertId}`;
}

function concertStageKey(concertId: string): string {
  return `concert_stage_v3:${concertId}`;
}

export function searchMemoKey(entityId: string, query: string): string {
  // Indexers can distinguish literal punctuation and accents, even when the title matcher folds them.
  const spelling = query.trim();
  let hash = 0x811c9dc5;
  for (let i = 0; i < spelling.length; i++) {
    hash = Math.imul(hash ^ spelling.charCodeAt(i), 0x01000193);
  }
  return `sq_v2:${entityId}:${normalizeText(spelling).slice(0, 64)}:${(hash >>> 0).toString(16)}`;
}

interface SearchQueryMemo {
  status: "inflight" | "done";
  searchId?: string;
  at: number;
  rawCount: number;
  candidates?: SourceCandidate[];
  /** An indexer did not answer: the result may grow. */
  incomplete?: boolean;
}

/** How many times an inconclusive concert search is retried in a few minutes. */
const MAX_INCONCLUSIVE_SEARCHES = 8;
const INCONCLUSIVE_WINDOW_MS = 3 * 60 * 1000;
/** An answer some indexers did not finish is reused only briefly. */
const INCOMPLETE_MEMO_TTL_MS = 30 * 1000;
const ALBUM_RETRY_MS = 30_000;
/** A refused answer pends this long before the host asks again. */
const REFUSED_RETRY_MS = 1000;
const UNCONFIRMED_NEGATIVE_GRACE_MS = 2 * 60 * 1000;

/** A miss requires an answer from every applicable indexer. A cache-only skip is inconclusive. */
export function searchIncomplete(res: ReturnType<HostEnv["sources"]["resolve"]> | null | undefined): boolean {
  if (res?.done === false || res?.pending?.length) return true;
  const indexers = res?.indexers ?? [];
  return !indexers.some((indexer) => indexer.status === "answered") ||
    indexers.some((indexer) =>
      indexer.status !== "answered" && !(indexer.status === "error" && indexer.error === "category_unsupported")
    );
}

/**
 * Whether the host refused an indexer_search: every indexer it reports came back "skipped" and at
 * least one of them is not paused by its circuit breaker. Ether does this to a speculative
 * (background or prefetch) search whose resolve budget is spent. What those indexers would have found
 * is unknown, so an empty answer is never "nothing exists". A search where only some indexers are
 * skipped (a Usenet-only search skips torrent indexers) is an ordinary answer.
 */
export function searchRefused(res: ReturnType<HostEnv["sources"]["resolve"]> | null | undefined): boolean {
  if (!res || res.done === false || (Array.isArray(res.pending) && res.pending.length > 0)) return false;
  const indexers = res.indexers ?? [];
  return (
    indexers.length > 0 &&
    indexers.every((s) => s.status === "skipped") &&
    indexers.some((s) => s.reason !== "paused_backoff")
  );
}

function compactCandidateForMemo(c: SourceCandidate): SourceCandidate {
  const out: SourceCandidate = {};
  if (c.infoHash) out.infoHash = c.infoHash;
  if (c.magnet) out.magnet = c.magnet;
  if (c.nzbUrl) out.nzbUrl = c.nzbUrl;
  if (c.nzbRef) out.nzbRef = c.nzbRef;
  if (c.title) out.title = c.title;
  if (typeof c.size === "number") out.size = c.size;
  if (typeof c.seeders === "number") out.seeders = c.seeders;
  if (typeof c.cached === "boolean") out.cached = c.cached;
  if (c.indexer) out.indexer = c.indexer;
  if (c.indexerId) out.indexerId = c.indexerId;
  if (typeof c.score === "number") out.score = c.score;
  if (typeof c.resolution === "number") out.resolution = c.resolution;
  if (c.source) out.source = c.source;
  if (c.codec) out.codec = c.codec;
  if (c.pluginRelease) out.pluginRelease = { plugin: c.pluginRelease.plugin, id: c.pluginRelease.id };
  return out;
}

/**
 * Returns true when `narrower` contains every normalized token of `broader` (plus extra
 * terms such as a release year). On Newznab/Torznab AND-searches, a strictly narrower query
 * cannot match anything when the broader query already returned 0 results.
 */
export function isStrictlyNarrowerQuery(broader: string, narrower: string): boolean {
  const bToks = normalizeText(broader).split(/\s+/).filter(Boolean);
  const nToks = new Set(normalizeText(narrower).split(/\s+/).filter(Boolean));
  if (bToks.length === 0 || nToks.size <= bToks.length) return false;
  return bToks.every((t) => nToks.has(t));
}

interface ConcertResolveTarget {
  id: string;
  artistName: string;
  title: string;
  year: number;
  filmedYear: number;
  durationSec: number;
  imdbId?: string;
  standaloneTitle?: boolean;
}

interface ListedCandidate {
  ref: string;
  files: ReleaseFile[];
  cached: boolean;
  /**
   * An album's match of those files, kept with them when the usenet_check was deferred: matching a big archive
   * (39 tracks of a multi-volume RAR) can take most of a slice, and redoing it every slice leaves no room for
   * the check (the deferral then repeats until the play times out).
   */
  match?: AlbumFileMatchResult;
  /** Set on a listing kept from the slice that deferred its check: that check runs now, whatever time is left. */
  resumed?: boolean;
  healthPending?: boolean;
  checkAfter?: number;
}

interface ConcertResolveStage {
  concert: ConcertResolveTarget;
  preRanked: Array<{ cand: SourceCandidate; score: number }>;
  nextIdx: number;
  verified: VerifiedConcertRelease[];
  archiveFallbacks: VerifiedConcertRelease[];
  debridFallbacks: VerifiedConcertRelease[];
  excludedSig: string;
  rawCandidateCount?: number;
  usenetChecksUsed?: number;
  usenetCheckDisabled?: boolean;
  /** release_files of the candidate at nextIdx whose usenet_check was deferred to this slice. */
  listed?: ListedCandidate;
  /** The search or file verification did not run to completion. */
  searchIncomplete?: boolean;
}

interface AlbumQuery {
  text: string;
  broader?: string;
}

interface UsenetAlbumProgress {
  nextQuery: number;
  lastSearchAt: number;
  searches: number[];
  emptyQueries: string[];
  ready: Array<{ cand: SourceCandidate; score: number }>;
  checking: Array<{ cand: SourceCandidate; score: number; listing?: ListedCandidate }>;
  probed: string[];
  probedTitles?: string[];
  healthCalls?: number;
}

interface AlbumSearchProgress {
  nextQuery: number;
  emptyQueries: string[];
}

// Prefer new titles, then distinct sizes of an edition already tried.
function editions<T extends { cand: SourceCandidate }>(rows: T[], tried = new Set<string>()): T[] {
  const seen = new Set(tried), first: T[] = [], alternatives: T[] = [];
  for (const row of rows) {
    const title = isUsenetCandidate(row.cand) ? normalizeText(row.cand.title || "") : "";
    const key = title + "|" + (row.cand.size || 0);
    if (title && seen.has(key)) continue;
    (title && seen.has(title) ? alternatives : first).push(row);
    seen.add(title).add(key);
  }
  return first.concat(alternatives);
}
interface ResolveStage {
  searchedAt?: number;
  album: CanonicalAlbum;
  preRanked: Array<{ cand: SourceCandidate; score: number }>;
  nextIdx: number;
  verified: VerifiedAlbumRelease[];
  /** One source-plugin copy was probed behind verified ordinary releases (it verified or not): no second one. */
  pluginProbed?: boolean;
  archiveFallbacks: VerifiedAlbumRelease[];
  debridFallbacks: VerifiedAlbumRelease[];
  search?: AlbumSearchProgress;
  usenet?: UsenetAlbumProgress;
  previousRefs?: string[];
  excludedSig: string;
  rawCandidateCount?: number;
  usenetChecksUsed?: number;
  usenetCheckDisabled?: boolean;
  /** release_files of the candidate at nextIdx whose usenet_check was deferred to this slice. */
  listed?: ListedCandidate;
  /** The search or file verification did not run to completion. */
  searchIncomplete?: boolean;
}

/** A release a source plugin answered the search with: Ether lists and opens it through that plugin. */
export function isPluginCandidate(c: SourceCandidate): boolean {
  return Boolean(c.pluginRelease?.plugin && c.pluginRelease?.id) && !c.infoHash && !c.magnet && !c.nzbUrl && !c.nzbRef;
}

/** The shortlist an album resolve works through: the usual cap of other candidates, plus a separate allowance for plugin releases. */
export function capFileListProbes<T extends { cand: SourceCandidate }>(ordered: T[]): T[] {
  return [
    ...ordered.filter((x) => !isPluginCandidate(x.cand)).slice(0, MAX_FILE_LIST_PROBES),
    ...ordered.filter((x) => isPluginCandidate(x.cand)).slice(0, MAX_PLUGIN_PROBES),
  ];
}

function releaseSourceOf(candidate: SourceCandidate): ReleaseSource {
  if (isPluginCandidate(candidate)) return "plugin";
  return isUsenetCandidate(candidate) ? "usenet" : "debrid";
}

export function candidateRefOf(c: SourceCandidate): string {
  if (isPluginCandidate(c)) return `plg:${c.pluginRelease!.plugin}:${c.pluginRelease!.id}`;
  if (c.infoHash) return `ih:${c.infoHash.toLowerCase()}`;
  if (c.nzbUrl) return `nzb:${c.nzbUrl}`;
  if (c.nzbRef) return `nzb:ref:${c.nzbRef}`;
  if (c.magnet) return `mag:${c.magnet.slice(0, 80)}`;
  return `title:${normalizeText(c.title || "")}`;
}

/**
 * Identify true Usenet NZB candidates while rejecting Cardigann torrent-site URLs
 * (e.g., LimeTorrents HTML/.torrent links placed in nzbUrl when infoHash is absent).
 */
export function isUsenetCandidate(c: SourceCandidate): boolean {
  if ((!c.nzbUrl && !c.nzbRef) || c.infoHash || c.magnet) return false;
  if (typeof c.seeders === "number" && c.seeders > 0) return false;
  const idx = String(c.indexer || "").toLowerCase();
  if (/torrent|pirate|1337x|nyaa|rarbg|yts|eztv|rutracker|kickass|magnet/i.test(idx)) {
    return false;
  }
  const url = String(c.nzbUrl).toLowerCase();
  if (/(?:^|\/|-)torrent(?:\b|\/|\.|$)|limetorrents|1337x|thepiratebay/i.test(url)) {
    return false;
  }
  return true;
}

export interface QualityClassification {
  tier: VerifiedAlbumRelease["qualityTier"];
  codec: string;
  mime: string;
  label: string;
  /** Preference score where higher is better. */
  points: number;
  lossless: boolean;
}

/**
 * Classify release quality from candidate title (and verified audio file extensions when known).
 * Enforces owner priority: FLAC > ALAC/WAV > MP3 320 / V0 / AAC 256+ / Opus > lower lossy.
 */
export function classifyReleaseQuality(
  title: string,
  files?: ReleaseFile[],
  pref: QualityPreference = "flac_preferred"
): QualityClassification {
  const t = String(title || "");
  const audioExts = (files || [])
    .map((f) => audioFormatOfPath(f.path))
    .filter((info): info is NonNullable<typeof info> => info !== null);

  const hasFlacFile = audioExts.some((a) => a.ext === "flac");
  const hasLosslessFile = audioExts.some((a) => a.lossless);
  const firstFile = audioExts[0];

  const is24Bit = /\b(?:24\s*-?\s*bit|24bit|24b\s*[-_/ ]\s*(?:44(?:\.1)?|48|88(?:\.2)?|96|176(?:\.4)?|192)\s*k?hz|24[-_/ ]?(?:44|48|88|96|176|192)|hi-?res)\b/i.test(t);
  const isFlacTitle = /\bflac\b/i.test(t);
  const isVinyl = /\b(?:vinyl|lp\s*rip|pbthal)\b/i.test(t);
  const isWebOrCd = /\b(?:web|cd|qobuz|tidal|bandcamp|cdrip|eac)\b/i.test(t);

  if (hasFlacFile || (!firstFile && isFlacTitle)) {
    const tier: VerifiedAlbumRelease["qualityTier"] = is24Bit ? "flac24" : "flac";
    const sourceDetail = is24Bit ? "24-bit Lossless" : isWebOrCd ? "WEB/CD Lossless" : isVinyl ? "Vinyl Lossless" : "Lossless";
    // Slightly prefer clean WEB/CD FLAC over noisy vinyl rips unless 24-bit.
    let points = is24Bit ? 105 : 100;
    if (isVinyl && !is24Bit) points -= 6;
    if (pref === "high_bitrate") points = 92;
    return {
      tier,
      codec: "FLAC",
      mime: "audio/flac",
      label: `FLAC · ${sourceDetail}`,
      points,
      lossless: true,
    };
  }

  if (hasLosslessFile || (!firstFile && /\b(?:alac|wav|aiff|wavpack|lossless)\b/i.test(t))) {
    const codec = firstFile?.codec || (/\balac\b/i.test(t) ? "ALAC" : "WAV");
    const mime = firstFile?.mime || (codec === "ALAC" ? "audio/mp4" : "audio/wav");
    return {
      tier: "lossless",
      codec,
      mime,
      label: `${codec} · Lossless`,
      points: pref === "high_bitrate" ? 88 : 92,
      lossless: true,
    };
  }

  const is320OrHigh =
    /\b(?:320(?:k|kbps)?|cbr\s*320|v0|aac\s*256|m4a\s*256|itunes\s*plus|opus)\b/i.test(t) ||
    firstFile?.ext === "opus" ||
    firstFile?.ext === "m4a" ||
    firstFile?.ext === "aac";

  if (is320OrHigh) {
    const codec = firstFile?.codec || (/\baac|m4a\b/i.test(t) ? "AAC" : /\bopus\b/i.test(t) ? "Opus" : "MP3");
    const mime = firstFile?.mime || (codec === "AAC" ? "audio/mp4" : codec === "Opus" ? "audio/opus" : "audio/mpeg");
    const bitTag = codec === "MP3" ? (/\bv0\b/i.test(t) ? "V0" : "320") : "High";
    return {
      tier: "lossy_high",
      codec,
      mime,
      label: `${codec} ${bitTag}`,
      points: pref === "lossless_only" ? -1000 : pref === "high_bitrate" ? 96 : 70,
      lossless: false,
    };
  }

  const codec = firstFile?.codec || "MP3";
  const mime = firstFile?.mime || "audio/mpeg";
  return {
    tier: "lossy",
    codec,
    mime,
    label: codec,
    points: pref === "lossless_only" ? -1000 : 45,
    lossless: false,
  };
}

/** Words in a release name that describe the release, not its title. */
const RELEASE_DESCRIPTION_WORDS = new Set(
  (
    "flac mp3 wav alac aac ogg opus ape wma dsd sacd mqa web cd cds cdm cdr vinyl lp rip remaster remastered " +
    "deluxe edition expanded anniversary special limited reissue lossless album self titled the and " +
    "retail proper repack real read nfo scene digital stereo mono hdtracks qobuz tidal bit khz kbps " +
    "vbr cbr disc discs box set bonus tracks track japan japanese usa germany europe import version"
  ).split(" ")
);

/**
 * A self-titled album ("Metallica" by Metallica) matches every release of the artist by name
 * alone. Tells apart the ones that name another title: the album's name appears once only, and
 * the rest of the release name carries title words (or one such word without the album's year).
 */
export function selfTitledNeedsFileMatch(
  relTitle: string,
  normArtist: string,
  normAlbum: string,
  albumYear: number
): boolean {
  if (!normAlbum || normAlbum !== normArtist) return false;
  // A post named after a file ('[2/6] "Folder/Artist - Title.flac"') repeats the artist in its
  // path: judge the first part of the path that names the artist.
  const segments = relTitle
    .trim()
    .replace(/^\[\d+\/\d+\]\s*/, "")
    .replace(/^["']/, "")
    .split("/");
  const folder = segments.find((seg) => normalizeText(seg).includes(normArtist)) ?? relTitle;
  // A scene name ends in "-GROUP": the group is not a title word.
  const named = /^[^\s]+-[^\s]+-[^\s]+$/.test(folder) ? folder.replace(/-[A-Za-z0-9]{2,14}$/, "") : folder;
  const own = new Set(normArtist.split(/\s+/));
  const isTitleWord = (w: string) => /^[a-z]{3,}$/.test(w) && !own.has(w) && !RELEASE_DESCRIPTION_WORDS.has(w);
  const norm = normalizeText(named);
  const parts = norm.split(normAlbum);
  if (parts.length - 1 >= 2) {
    // "Artist - Artist" and "Artist - 1991 - Artist" name the album; "Artist - Mandatory Artist" does not.
    const between = parts[1].split(/\s+/).filter(Boolean);
    if (!between.some(isTitleWord)) return false;
  }
  const extra = norm.split(/\s+/).filter(isTitleWord);
  if (extra.length >= 2) return true;
  const years = Array.from(named.matchAll(/\b(19\d{2}|20\d{2})\b/g)).map((m) => Number(m[1]));
  const yearNamed = albumYear > 0 && years.includes(albumYear);
  // One other word beside the album's year is a label or a pressing, unless the release is a single.
  if (extra.length === 1) return !yearNamed || /\b(?:cds|cdm|cd\s*single|single|maxi)\b/i.test(named);
  // No other title word: still another release when it is dated to another year and is not a remaster.
  return years.length > 0 && albumYear > 0 && !yearNamed && !/remaster|reissue|anniversary/i.test(named);
}

function albumTitleWithoutSubtitle(title: string): string {
  const core = coreReleaseTitle(title);
  const short = core.split(/\s+[-–—:]\s+|:\s*|\s*[\(\[]/)[0].trim();
  const words = indexerQueryText(short).toLowerCase();
  return words.length >= 3 && words !== indexerQueryText(core).toLowerCase() ? short : "";
}

/** Compare full words, including letters and marks not covered by the legacy title scorer. */
function containsTitlePhrase(release: string, title: string): boolean {
  const phrase = normalizeSeriesNumbers(indexerQueryText(title).toLowerCase());
  return Boolean(phrase) && ` ${normalizeSeriesNumbers(indexerQueryText(release).toLowerCase())} `.includes(` ${phrase} `);
}

/**
 * Score how well an indexer candidate title matches the canonical album BEFORE fetching file lists.
 */
export function preScoreAlbumCandidate(
  candidate: SourceCandidate,
  album: {
    artistName: string;
    title: string;
    year: number;
    releaseType: ReleaseType;
    durationSec: number;
  },
  pref: QualityPreference,
  options?: { allowUnconfirmedTorrent?: boolean }
): { accepted: boolean; score: number; reasons: string[] } {
  const relTitle = String(candidate.title || "").trim();
  if (!relTitle) return { accepted: false, score: 0, reasons: ["empty candidate title"] };

  const variousArtists = isVariousArtists(album.artistName);
  // A "Various Artists" album is a compilation whatever Deezer calls it: "VA-" and
  // "Various Artists" in a release name are what it should look like, not a reason to reject.
  const rej = isRejectedReleaseForRequest(relTitle, album.title, variousArtists ? "compilation" : album.releaseType, {
    artistName: album.artistName,
  });
  if (rej.rejected) {
    return { accepted: false, score: 0, reasons: [rej.reason || "rejected release type"] };
  }

  const qual = classifyReleaseQuality(relTitle, undefined, pref);
  if (qual.points < 0) {
    return { accepted: false, score: 0, reasons: ["lossy release rejected by lossless_only setting"] };
  }

  const normRel = normalizeText(relTitle);
  const normArtist = normalizeText(album.artistName);
  const cleanAlbum = coreReleaseTitle(album.title);
  const normAlbum = normalizeText(cleanAlbum);

  const reasons: string[] = [];

  // Artist match check (all significant artist tokens or strong similarity)
  const artistTokens = normArtist.split(/\s+/).filter((t) => t.length >= 2 && t !== "the");
  const relWords = new Set(normRel.split(/\s+/));
  let artistHits = 0;
  for (const tok of artistTokens) {
    if (relWords.has(tok) || normRel.includes(tok)) artistHits++;
  }
  const artistRatio = variousArtists ? 1 : artistTokens.length > 0 ? artistHits / artistTokens.length : 1;

  // Album title match check
  const seriesRelease = normalizeSeriesNumbers(normRel);
  const albumTokens = normalizeSeriesNumbers(normAlbum).split(/\s+/).filter((t) => t.length >= 2 && t !== "the" && t !== "and");
  let albumHits = 0;
  for (const tok of albumTokens) {
    if (seriesRelease.includes(tok)) albumHits++;
  }
  const useUnicodeTitle = !normAlbum || /[^\x00-\x7f]/.test(indexerQueryText(cleanAlbum));
  const albumRatio = useUnicodeTitle
    ? Number(containsTitlePhrase(relTitle, cleanAlbum))
    : albumTokens.length > 0 ? albumHits / albumTokens.length : Number(normRel.includes(normAlbum));

  if (artistRatio < 0.6) {
    return { accepted: false, score: 0.1, reasons: ["artist name mismatch"] };
  }
  // With no artist to confirm the match, a Various Artists album needs a closer title.
  if (albumRatio < (variousArtists ? 0.8 : 0.65)) {
    if (!containsTitlePhrase(relTitle, albumTitleWithoutSubtitle(album.title))) {
      return { accepted: false, score: 0.2, reasons: ["album title mismatch"] };
    }
    reasons.push("subtitle omitted: check track files");
  }

  let score = qual.points * 0.45 + artistRatio * 20 + albumRatio * 25;
  reasons.push(qual.label);
  if (selfTitledNeedsFileMatch(relTitle, normArtist, normAlbum, album.year)) {
    score -= 25;
    reasons.push("self-titled album: check track files");
  }


  // "Vol. 2" or "Part II" is a different album from "Vol. 1" or "Part I".
  const wantVolumes = seriesNumbers(cleanAlbum);
  if (wantVolumes.size > 0) {
    const gotVolumes = seriesNumbers(relTitle);
    for (const [marker, wanted] of wantVolumes) {
      const found = gotVolumes.get(marker);
      if (found && [...found].some((number) => !wanted.has(number))) {
        return { accepted: false, score: 0.2, reasons: ["different volume or part"] };
      }
    }
  }

  // Exact contiguous album phrase boost
  if (normAlbum.length >= 3 && normRel.includes(normAlbum)) {
    score += 8;
    reasons.push("exact album title");
  }

  // Year match bonus/penalty
  if (album.year > 0) {
    const years = Array.from(relTitle.matchAll(/\b(19\d{2}|20\d{2})\b/g)).map((m) => Number(m[1]));
    if (years.includes(album.year)) {
      score += 8;
      reasons.push(`year ${album.year}`);
    } else if (years.length > 0) {
      const closest = Math.min(...years.map((y) => Math.abs(y - album.year)));
      if (closest <= 1) score += 4;
      else if (closest > 15 && !/\bremaster|reissue|anniversary\b/i.test(relTitle)) score -= 6;
    }
  }

  // Availability / source signals:
  // Strongly prefer cached Debrid releases because release_files returns exact inner audio paths
  // in ~150ms (unlike RAR-packed Usenet posts whose inner members cannot be inspected before download).
  const isUsenet = isUsenetCandidate(candidate);
  if (isPluginCandidate(candidate)) {
    // A source plugin's release lists its real files and opens on demand.
    score += 4;
    reasons.push("Source plugin");
  } else if (candidate.cached && !isUsenet) {
    score += 22;
    reasons.push("Debrid cached");
  } else if (isUsenet) {
    score += 6;
    reasons.push("Usenet");
    // On Usenet, classic scene releases (e.g. "Artist-Album-WEB-FLAC-2023-GROUP") are almost
    // always multi-part RAR archives (often DMCA'd or with scene-renamed inner files), whereas
    // P2P/unpacked posts ("[PMEDIA]", "(flac)", "[FLAC]") usually contain direct .flac/.mp3 files.
    const candTitle = String(candidate.title || "");
    const looksSceneRar = /(?:^|[\s._-])(?:WEB|CD|VINYL|24BIT|16BIT|FLAC)[\s._-]+(?:19\d\d|20\d\d)-[A-Za-z0-9]{2,14}$/i.test(candTitle.trim());
    const looksUnpackedP2P = /\[PMEDIA\]|\(flac\)|\[FLAC\]|\(24bit[- ]?\d+khz\)|\[24Bit-\d+kHz\]/i.test(candTitle);
    if (looksUnpackedP2P && !looksSceneRar) {
      score += 8;
      reasons.push("P2P unpacked likely");
    } else if (looksSceneRar) {
      score -= 14;
      reasons.push("scene RAR likely");
    }
  } else if (options?.allowUnconfirmedTorrent && (candidate.infoHash || candidate.magnet)) {
    // Providers without a bulk cache-check API (Real-Debrid, AllDebrid, Debrid-Link)
    // return cached=false on debrid_check and verify cache at acquire time.
    const seeders = typeof candidate.seeders === "number" ? candidate.seeders : 0;
    if (seeders >= 20) {
      score += 10;
      reasons.push("Debrid fallback (well-seeded)");
    } else if (seeders >= 5) {
      score += 6;
      reasons.push("Debrid fallback (seeded)");
    } else if (seeders >= 1) {
      score += 3;
      reasons.push("Debrid fallback");
    } else {
      score -= 8;
      reasons.push("Debrid fallback (unconfirmed seeders)");
    }
  } else {
    // Uncached torrents cannot have release_files inspected and won't play instantly.
    score -= 40;
  }

  // Single-file image+.cue rips cannot serve individual tracks via fileIndex.
  if (/\bimage\s*\+?\s*\.?\s*cue\b/i.test(String(candidate.title || ""))) {
    score -= 35;
    reasons.push("single-file cue image");
  }

  // Size sanity check against album duration
  if (candidate.size && candidate.size > 0 && album.durationSec > 60) {
    // A name that states no format ("Artist - Album (1973) [24B-192kHz]", "Artist-Album-WEB-2021-GRP")
    // is classed lossy, but may well be FLAC, even hi-res: bound it by the lossless rate, not MP3's.
    const formatNamed = /\b(?:flac|alac|wav|aiff|wavpack|lossless|mp3|aac|m4a|opus|ogg|320(?:k|kbps)?|v0|v2|256(?:k|kbps)?)\b/i.test(relTitle);
    const expectedBytes = (album.durationSec * (qual.lossless || !formatNamed ? 950 : 280) * 1000) / 8;
    const ratio = candidate.size / expectedBytes;
    // A large release can be a box set or video. Low bitrates alone say nothing
    // about how many tracks an audio release carries.
    if (ratio > 9.0) {
      return { accepted: false, score: 0.1, reasons: ["size outside plausible album range"] };
    }
  }

  return { accepted: true, score, reasons };
}

export interface ExpandedReleaseFile {
  index: number;
  path: string;
  size: number;
  isArchiveMember: boolean;
  archivePath?: string;
  stored?: boolean;
}

/**
 * Expand archive inner members returned by Ether's release_files (f.members) into
 * selectable file entries while preserving each member's exact inner path verbatim.
 */
export function expandReleaseFiles(files: ReleaseFile[]): ExpandedReleaseFile[] {
  const out: ExpandedReleaseFile[] = [];
  for (const f of files) {
    if (Array.isArray(f.members) && f.members.length > 0) {
      for (const m of f.members) {
        if (!m || typeof m.path !== "string" || !m.path.trim()) continue;
        out.push({
          index: typeof m.index === "number" ? m.index : 0,
          path: m.path,
          size: typeof m.size === "number" ? m.size : 0,
          isArchiveMember: true,
          archivePath: f.path,
          stored: m.stored,
        });
      }
    } else {
      out.push({
        index: f.index,
        path: f.path,
        size: f.size,
        isArchiveMember: false,
      });
    }
  }
  return out;
}

export interface AlbumFileMatchResult {
  matched: boolean;
  partial?: boolean;
  superset?: boolean;
  isArchive?: boolean;
  reason?: string;
  averageConfidence: number;
  audioFileCount: number;
  tracks: Record<string, TrackFileMapping>;
  quality: QualityClassification;
}

/**
 * Verify a candidate release's file list against the canonical album tracklist.
 * - Expands archive inner members (f.members) when returned by release_files.
 * - Filters to audio files (ignoring .jpg/.cue/.log/.nfo/.par2).
 * - Bounds the size of the release and requires exact, ordered matches for larger editions.
 * - Maps every canonical track 1-to-1 to its exact file/member by disc/track number, title, and duration/size.
 */
export function matchAlbumReleaseFiles(
  album: CanonicalAlbum,
  releaseTitle: string,
  files: ReleaseFile[],
  pref: QualityPreference,
  // allowPartial: a folder that holds only some of the album's tracks still serves those tracks,
  // provided its own files are the album's. For a last-resort source, where what one person
  // shares is all there is.
  opts?: { allowPartial?: boolean; allowIncomplete?: boolean }
): AlbumFileMatchResult {
  const expanded = expandReleaseFiles(files);
  const emptyFail = (reason: string): AlbumFileMatchResult => ({
    matched: false,
    reason,
    averageConfidence: 0,
    audioFileCount: 0,
    tracks: {},
    quality: classifyReleaseQuality(releaseTitle, expanded, pref),
  });

  const audioFiles = expanded
    .map((f) => ({ file: f, fmt: audioFormatOfPath(f.path) }))
    .filter((x): x is { file: ExpandedReleaseFile; fmt: NonNullable<ReturnType<typeof audioFormatOfPath>> } => {
      if (!x.fmt) return false;
      // Ignore tiny sample/preview/macOS resource-fork files like "._01.flac"
      const base = x.file.path.replace(/\\/g, "/").split("/").pop() || "";
      if (base.startsWith("._")) return false;
      if (x.file.size > 0 && x.file.size < 40_000) return false;
      return true;
    });

  const quality = classifyReleaseQuality(
    releaseTitle,
    audioFiles.map((a) => a.file),
    pref
  );

  if (quality.points < 0) {
    return emptyFail("lossy files rejected by lossless_only setting");
  }

  const canonicalCount = album.tracks.length;
  if (canonicalCount === 0) return emptyFail("canonical album has no tracks");
  if (audioFiles.length === 0) return emptyFail("release contains no audio files");

  // Track-count guard:
  // - Reject multi-album packs / discographies (too many tracks).
  // - Reject tiny/broken releases with far fewer audio files than the album.
  // - Allow standard studio editions (e.g. 10-12 tracks) to serve core tracks of Deluxe /
  //   Anniversary / Expanded editions (e.g. 16-30 tracks) when >=80% of the release's OWN audio
  //   files map cleanly to canonical tracks with strong confidence (full editions still outrank them).
  const isExpandedCanonical =
    stripEditionSuffix(album.title).toLowerCase() !== album.title.trim().toLowerCase() ||
    /\b(?:deluxe|anniversary|expanded|complete|special|super|bonus|encore|remaster|legacy|ultimate|edition)\b/i.test(album.title);
  const minRequiredFiles = (opts?.allowPartial || opts?.allowIncomplete) ? 1 : isExpandedCanonical ? Math.min(canonicalCount, 5) : canonicalCount;
  if (audioFiles.length < minRequiredFiles) {
    return emptyFail(`incomplete release: ${audioFiles.length} audio files < ${minRequiredFiles} tracks`);
  }
  // One song on another release: the release's own size bounds the files, not the target's.
  const sizeBasis = album.recordingTarget ? Math.max(album.recordingTarget.releaseTrackCount, canonicalCount) : canonicalCount;
  const extraFiles = Math.min(4, Math.max(2, Math.floor(sizeBasis * 0.25)));
  const superset = !album.recordingTarget && !opts?.allowPartial && !opts?.allowIncomplete &&
    audioFiles.length > canonicalCount;
  const maxAllowedFiles = sizeBasis + (superset && canonicalCount > 1 ? Math.min(80, sizeBasis * 2) : extraFiles);
  if (audioFiles.length > maxAllowedFiles ||
      (superset && /\b(?:discography|box\s*set|complete albums|collection of albums)\b/i.test(releaseTitle))) {
    return emptyFail(`mismatched track count: ${audioFiles.length} audio files vs ${canonicalCount} expected`);
  }

  // Precompute normalized title forms ONCE per file & track (critical for 40-80 track box sets in WASM).
  const exactTitle = (title: string) => indexerQueryText(title).toLowerCase();
  const albumArtist = exactTitle(album.artistName);
  // Read names the way the whole release is laid out, not file by file:
  // - a prefix every name shares ("Artist - Album - 01 Title.flac") is not part of the title;
  // - "101", "102", ... on every file is disc 1, track 1, 2, ... even on a one-disc album.
  const splitPath = (p: string) => {
    const norm = p.replace(/\\/g, "/");
    const slash = norm.lastIndexOf("/");
    const dir = slash >= 0 ? norm.slice(0, slash + 1) : "";
    const file = norm.slice(slash + 1);
    const dot = file.lastIndexOf(".");
    return { dir, base: dot > 0 ? file.slice(0, dot) : file, ext: dot > 0 ? file.slice(dot) : "" };
  };
  const pathParts = audioFiles.map((af) => splitPath(af.file.path));
  const sharedPrefix = sharedNamePrefix(pathParts.map((p) => p.base));
  const prefixSegments = sharedPrefix ? sharedPrefix.trimEnd().split(/\s+-\s+/).length : 0;
  const trimmedBases = pathParts.map((p) => p.base.split(/\s+-\s+/).slice(prefixSegments).join(" - "));
  const exactPrefix = exactTitle(sharedPrefix);
  const exactAlbum = exactTitle(album.title);
  const artistPrefix = exactTitle(album.artistName);
  const knownPrefix = exactPrefix === artistPrefix || exactPrefix === `${artistPrefix} ${exactAlbum}`;
  const hasNumber = (base: string) => /^\d{1,4}(?:\s*[-._)\]]+\s*|\s+)/.test(base);
  const useSharedPrefix = Boolean(sharedPrefix) && (!opts?.allowPartial || knownPrefix) && trimmedBases.every(hasNumber);
  const bases = useSharedPrefix ? trimmedBases : pathParts.map((p) => p.base);
  const compactPositions = bases.map((base) => base.match(COMPACT_DISC_TRACK));
  const discStarts = new Set(compactPositions.filter((part) => part && Number(part[2]) === 1).map((part) => part![1]));
  const compactDiscTrack = compactPositions.length > 1 &&
    compactPositions.every((part) => part && Number(part[2]) > 0 && discStarts.has(part[1]));

  const parsedFiles = audioFiles.map((af, idx) => {
    const pp = pathParts[idx];
    const parsed = parseTrackFilename(pp.dir + bases[idx] + pp.ext, album.discCount, !opts?.allowPartial, compactDiscTrack);
    // If an archive member has no disc directory/prefix of its own (e.g. "01 - Track.flac" inside "CD2.rar"),
    // infer the disc number from the parent archive volume filename for scoring only — never mutate af.file.path.
    if (af.file.isArchiveMember && parsed.disc === null && af.file.archivePath) {
      const archDisc = af.file.archivePath.match(
        /(?:^|[\s._\-\/])(?:cd|disc|disk|d)\s*[._\-]?\s*0?([1-9])(?=$|[\s._\-\/])/i
      );
      if (archDisc) {
        parsed.disc = Number(archDisc[1]);
      }
    }
    const cleanGuess = stripFeaturing(stripEditionSuffix(parsed.titleGuess));
    const cleanBase = stripFeaturing(parsed.baseName);
    return {
      ...af,
      parsed,
      exactFileTitle: opts?.allowPartial ? exactTitle(parsed.titleWithArtist) : "",
      recordingKey: recordingTitleKey(parsed.titleWithArtist),
      alternateFolder: /\b(?:live at|live in|live from|demos?|rehearsals?|outtakes?|acoustic versions?|remixes|alternate takes?)\b/i
        .test(indexerQueryText(pp.dir + (af.file.archivePath || ""))) ||
        /(?:^|\/)(?:(?:cd|disc|disk)[ ._-]*\d+[ ._-]*)?live(?:\/|$)/i.test(pp.dir),
      guessNorm: normalizeText(parsed.titleGuess),
      cleanGuessNorm: normalizeText(cleanGuess),
      cleanBaseNorm: normalizeText(cleanBase),
    };
  });

  // Vinyl rips ("A1", "A2", "B1", ...): the play order is side by side.
  if (parsedFiles.length > 1 && parsedFiles.every((pf) => pf.parsed.vinyl && pf.parsed.track === null)) {
    const order = parsedFiles
      .map((_pf, i) => i)
      .sort((a, b) => {
        const va = parsedFiles[a].parsed.vinyl!;
        const vb = parsedFiles[b].parsed.vinyl!;
        return va.side === vb.side ? va.n - vb.n : va.side.localeCompare(vb.side);
      });
    order.forEach((fi, pos) => {
      parsedFiles[fi].parsed.track = pos + 1;
    });
  }
  // A complete, numbered multi-disc rip can be listed as one disc by the catalogue.
  const flattened = new Map<number, number>();
  if (album.discCount <= 1 && parsedFiles.length === canonicalCount &&
    parsedFiles.every(({ parsed }) => parsed.disc !== null && parsed.track !== null) &&
    parsedFiles.some(({ parsed }) => parsed.disc! > 1)) {
    const order = parsedFiles.map(({ parsed }, index) => ({
      disc: parsed.disc!, track: parsed.track!, index,
    })).sort((a, b) => a.disc - b.disc || a.track - b.track);
    if (order.every(({ disc, track }, i) => {
      const previous = order[i - 1];
      return previous?.disc === disc ? track === previous.track + 1 : track === 1;
    })) {
      order.forEach(({ index }, i) => flattened.set(index, i + 1));
    }
  }

  // Untagged rips ("Track01.flac") carry nothing but a number: trust it only when the release
  // has exactly the album's track count, so the numbers line up one to one.
  const numberOnlyRelease =
    !opts?.allowPartial && !album.recordingTarget && exactAlbum !== artistPrefix &&
    parsedFiles.length === canonicalCount && parsedFiles.every((pf) => pf.parsed.untitled);
  const position = (disc: number, track: number) => `${disc}:${track}`;
  const numberedFiles = new Set(parsedFiles.map(({ parsed }) => position(parsed.disc ?? 1, parsed.track ?? 0)));
  const useDiscNumbers = numberOnlyRelease && numberedFiles.size === canonicalCount &&
    album.tracks.every((tr) => numberedFiles.has(position(tr.disc, tr.trackNumber)));
  const useFlatNumbers = numberOnlyRelease && !useDiscNumbers &&
    parsedFiles.every(({ parsed }) => parsed.disc === null) && numberedFiles.size === canonicalCount &&
    album.tracks.every((_, i) => numberedFiles.has(position(1, i + 1)));

  const preparedTracks = album.tracks.map((tr) => {
    const cleanTitle = stripFeaturing(stripEditionSuffix(tr.title));
    return {
      tr,
      exactTrackTitle: opts?.allowPartial ? exactTitle(tr.title) : "",
      trackArtist: opts?.allowPartial ? exactTitle(tr.artistName) : "",
      recordingKey: recordingTitleKey(tr.title),
      titleNorm: normalizeText(tr.title),
      cleanTitleNorm: normalizeText(cleanTitle),
    };
  });

  const exactGuess = (track: typeof preparedTracks[number], file: typeof parsedFiles[number]) =>
    (track.titleNorm && (track.titleNorm === file.guessNorm || track.titleNorm === file.cleanGuessNorm)) ||
    (track.cleanTitleNorm && (track.cleanTitleNorm === file.cleanGuessNorm || track.cleanTitleNorm === file.guessNorm));

  // When every file in a one-disc listing has a unique position and an
  // exact title, each aligned pair wins. A cross-position pair can score
  // at most .65, while an aligned exact pair scores at least .72.
  let numberedIndexes: number[] | undefined;
  if (!opts?.allowPartial && album.discCount <= 1 && !flattened.size &&
      numberedFiles.size === parsedFiles.length &&
      preparedTracks.every(({ tr }, ti) => tr.trackNumber === ti + 1)) {
    const byNumber = new Map(parsedFiles.map(({ parsed }, i) => [parsed.track, i]));
    const indexes = preparedTracks.map(({ tr }) => byNumber.get(tr.trackNumber) ?? -1);
    if (indexes.filter((fi) => fi >= 0).length === parsedFiles.length &&
        indexes.every((fi, ti) => fi < 0 ||
          (!parsedFiles[fi].parsed.untitled && exactGuess(preparedTracks[ti], parsedFiles[fi])))) {
      numberedIndexes = indexes;
    }
  }

  // Compute pairwise match scores between every canonical track and every audio file.
  const strictRecording = superset || Boolean(album.recordingTarget);
  const labeledAlternate = /[[(]\s*(?:live|demo|rehearsal|acoustic|remix)\b|\b(?:live|demo|rehearsal)\s+(?:recordings?|versions?|takes?)\b/i;
  if (superset && album.releaseType !== "live" && labeledAlternate.test(releaseTitle) &&
      !labeledAlternate.test(album.title) && !/\b(?:deluxe|anniversary|expanded|bonus)\b/i.test(releaseTitle)) {
    return emptyFail("larger edition is labeled as a different recording");
  }
  const alternateVersion = /\b(?:live (?:at|in|from)|demo (?:version|take)|alternate take|radio edit)\b|\b(?:live|demo|rehearsal|outtake|acoustic|remix)$/i;
  type Pair = { trackIdx: number; fileIdx: number; score: number; titleSim: number; sizeDistance: number };
  const pairs: Pair[] = [];

  for (let ti = 0; ti < preparedTracks.length; ti++) {
    const { tr, exactTrackTitle, trackArtist, titleNorm, cleanTitleNorm } = preparedTracks[ti];

    const alignedIndex = strictRecording ? undefined : numberedIndexes?.[ti];
    if (alignedIndex === -1) continue;
    const end = alignedIndex === undefined ? parsedFiles.length : alignedIndex + 1;
    for (let fi = alignedIndex ?? 0; fi < end; fi++) {
      const pf = parsedFiles[fi];
      let score = 0;

      // 1. Title similarity (primary signal, 0..0.55) with O(1) exact-match fast path.
      let titleSim: number;
      const recordingKey = preparedTracks[ti].recordingKey;
      const artist = exactTitle(tr.artistName) || albumArtist;
      const exactRecording = Boolean(recordingKey) &&
        (pf.recordingKey === recordingKey || pf.recordingKey === `${artist} ${recordingKey}`);
      if (!exactRecording && alternateVersion.test(pf.recordingKey) && !alternateVersion.test(recordingKey)) continue;
      if (strictRecording) {
        if (!exactRecording || pf.parsed.untitled) continue;
        if (pf.alternateFolder && album.releaseType !== "live" && !alternateVersion.test(recordingKey)) continue;
        if (pref === "lossless_only" && !pf.fmt.lossless) continue;
        if (superset && pf.parsed.track === null) continue;
        // Release listings provide bytes, so duration can only be checked for size plausibility.
        if (tr.durationSec > 15 && pf.file.size > 0) {
          const ratio = (pf.file.size * 8) / (tr.durationSec * pf.fmt.typicalKbps * 1000);
          if (ratio < 0.2 || ratio > 3.5) continue;
        }
        titleSim = 1;
      } else if (opts?.allowPartial) {
        // Keep recording qualifiers. The only optional filename prefix is a known artist.
        const exactMatch = exactTrackTitle && (
          pf.exactFileTitle === exactTrackTitle ||
          (albumArtist && pf.exactFileTitle === `${albumArtist} ${exactTrackTitle}`) ||
          (trackArtist && pf.exactFileTitle === `${trackArtist} ${exactTrackTitle}`)
        );
        if (!exactMatch) continue;
        titleSim = 1.0;
      } else if (exactGuess(preparedTracks[ti], pf)) {
        titleSim = 1.0;
      } else {
        const simDirect = normalizedTextSimilarity(titleNorm, pf.guessNorm);
        const simClean = titleNorm === cleanTitleNorm && pf.guessNorm === pf.cleanGuessNorm
          ? simDirect : normalizedTextSimilarity(cleanTitleNorm, pf.cleanGuessNorm);
        const simBase = pf.cleanBaseNorm === pf.cleanGuessNorm ? simClean : normalizedTextSimilarity(cleanTitleNorm, pf.cleanBaseNorm);
        titleSim = Math.max(simDirect, simClean, simBase * 0.9);
      }
      score += titleSim * 0.55;

      // 2. Disc + track number alignment (0..0.35)
      const fileDisc = pf.parsed.disc ?? 1;
      const discMatches = album.discCount <= 1 || pf.parsed.disc === null || fileDisc === tr.disc;
      const fileTrack = flattened.get(fi) ?? pf.parsed.track;
      const trackNumMatches = fileTrack !== null && fileTrack === tr.trackNumber;
      const flatIndexMatches = fileTrack !== null && fileTrack === ti + 1;

      if (flattened.size ? flatIndexMatches : discMatches && trackNumMatches) {
        score += 0.35;
      } else if (album.discCount > 1 && pf.parsed.disc === null && flatIndexMatches) {
        // Multi-disc release numbered sequentially 01..24 in one folder.
        score += 0.30;
      } else if (pf.parsed.track !== null && !trackNumMatches && !flatIndexMatches) {
        // Track number actively disagrees -> penalize unless title is nearly identical.
        score -= titleSim >= 0.9 ? 0.05 : 0.22;
      }
      if (!superset && album.discCount > 1 && pf.parsed.disc !== null && fileDisc !== tr.disc) {
        score -= 0.25;
      }

      if (pf.parsed.untitled) {
        const matchesPosition = useDiscNumbers
          ? fileDisc === tr.disc && trackNumMatches
          : useFlatNumbers && flatIndexMatches;
        if (!matchesPosition) continue;
        score = 0.55;
      }

      // 3. Duration vs file byte size sanity (0..0.10)
      let sizeDistance = 0;
      if (tr.durationSec > 15 && pf.file.size > 0) {
        const approxBytes = (tr.durationSec * pf.fmt.typicalKbps * 1000) / 8;
        const sizeRatio = pf.file.size / approxBytes;
        if (flattened.size) sizeDistance = Math.abs(Math.log(sizeRatio));
        if (sizeRatio >= 0.25 && sizeRatio <= 3.5) {
          score += 0.10;
        } else if (sizeRatio < 0.08 || sizeRatio > 8.0) {
          score -= 0.18;
        }
      } else {
        score += 0.05;
      }

      pairs.push({ trackIdx: ti, fileIdx: fi, score, titleSim, sizeDistance });
    }
  }

  // Unique 1-to-1 greedy optimal assignment by highest confidence pair.
  pairs.sort((a, b) => b.score - a.score ||
    (flattened.size ? b.titleSim - a.titleSim || a.sizeDistance - b.sizeDistance : 0));
  let selected = pairs;
  if (superset) {
    // Find the canonical sequence in disc/track order. The first full sequence
    // uses the main program before duplicate copies on later bonus discs.
    const comparePosition = (a: number, b: number) =>
      (parsedFiles[a].parsed.disc ?? 1) - (parsedFiles[b].parsed.disc ?? 1) ||
      parsedFiles[a].parsed.track! - parsedFiles[b].parsed.track!;
    const orderedTracks = preparedTracks.map(({ tr }, index) => ({ tr, index }))
      .sort((a, b) => a.tr.disc - b.tr.disc || a.tr.trackNumber - b.tr.trackNumber);
    selected = [];
    for (const { index } of orderedTracks) {
      const previous = selected[selected.length - 1];
      const match = pairs.filter((pair) => pair.trackIdx === index &&
        (!previous || comparePosition(previous.fileIdx, pair.fileIdx) < 0))
        .sort((a, b) => comparePosition(a.fileIdx, b.fileIdx) || b.score - a.score)[0];
      if (!match) return emptyFail("larger edition does not contain every canonical recording in order");
      selected.push(match);
    }
  } else if (album.recordingTarget && pairs.length !== 1) {
    return emptyFail("alternate release does not identify a unique recording");
  }
  const usedTracks = new Set<number>();
  const usedFiles = new Set<number>();
  const mapping: Record<string, TrackFileMapping> = {};
  let confidenceSum = 0;
  let usedArchiveMember = false;

  for (const p of selected) {
    if (usedTracks.has(p.trackIdx) || usedFiles.has(p.fileIdx)) continue;
    if (p.score < 0.42) continue;

    usedTracks.add(p.trackIdx);
    usedFiles.add(p.fileIdx);
    const tr = album.tracks[p.trackIdx];
    const pf = parsedFiles[p.fileIdx];
    const clamped = Math.max(0, Math.min(1, Math.round(p.score * 100) / 100));
    confidenceSum += clamped;

    if (pf.file.isArchiveMember) {
      usedArchiveMember = true;
      mapping[tr.id] = {
        fileHint: pf.file.path,
        isArchiveMember: true,
        size: pf.file.size,
        mime: pf.fmt.mime,
        confidence: clamped,
      };
    } else {
      mapping[tr.id] = {
        fileIndex: pf.file.index,
        file: pf.file.path,
        fileHint: pf.file.path,
        isArchiveMember: false,
        size: pf.file.size,
        mime: pf.fmt.mime,
        confidence: clamped,
      };
    }
  }

  const fullCoverage = usedTracks.size >= canonicalCount;
  const partialEditionAllowed =
    (isExpandedCanonical || opts?.allowPartial || opts?.allowIncomplete) &&
    usedTracks.size >= minRequiredFiles &&
    // A partial folder is judged by the names it matches exactly, so it may hold files the album
    // does not name (other editions, bonus tracks) without losing the tracks it does name; an
    // edition of the album still needs 80% of its own files to map.
    usedTracks.size >= Math.ceil(audioFiles.length * (opts?.allowPartial ? 0.5 : 0.8));

  if (!fullCoverage && !partialEditionAllowed) {
    return emptyFail(`only mapped ${usedTracks.size}/${canonicalCount} tracks cleanly`);
  }

  const averageConfidence = Math.round((confidenceSum / usedTracks.size) * 100) / 100;
  const minConf = strictRecording ? 0.5 : fullCoverage ? 0.58 : 0.7;
  if (averageConfidence < minConf) {
    return emptyFail(`low average track mapping confidence (${averageConfidence})`);
  }

  return {
    matched: true,
    partial: !fullCoverage,
    superset,
    isArchive: usedArchiveMember,
    averageConfidence,
    audioFileCount: audioFiles.length,
    tracks: mapping,
    quality: strictRecording
      ? classifyReleaseQuality(releaseTitle, selected.filter((pair) => usedFiles.has(pair.fileIdx))
        .map((pair) => parsedFiles[pair.fileIdx].file), pref)
      : quality,
  };
}

const GENERIC_TRACK_TITLES = new Set(["intro", "outro", "interlude", "home", "untitled", "prelude", "skit"]);

/**
 * The album track a release is probably the single of: with the album artist stripped, the
 * release title names one track of the album and not the album itself. Track titles that equal or
 * sit inside the album title (a title track), are shorter than 4 characters or are generic
 * ("intro") never count. Only a hint: callers use it together with a size check, never alone.
 */
export function archiveSingleTrackOf(
  album: { title: string; artistName?: string; tracks: Array<{ id: string; title: string }> },
  releaseTitle: string
): string | null {
  let name = ` ${normalizeText(releaseTitle)} `;
  const artist = normalizeText(album.artistName || "");
  if (artist) name = name.split(` ${artist} `).join(" ");
  const albumKey = normalizeText(stripEditionSuffix(album.title));
  let match: string | null = null;
  for (const tr of album.tracks) {
    const k = normalizeText(stripEditionSuffix(tr.title));
    if (k.length < 4 || GENERIC_TRACK_TITLES.has(k)) continue;
    if (albumKey && (k === albumKey || ` ${albumKey} `.includes(` ${k} `))) continue;
    const trackPhrase = ` ${k} `;
    if (!name.includes(trackPhrase)) continue;
    if (match || (albumKey && name.replace(trackPhrase, " ").includes(` ${albumKey} `))) return null;
    match = tr.id;
  }
  return match;
}

/** Scope a positively identified single without assuming any minimum audio bitrate. */
function archiveSingleTrackFallback(
  album: CanonicalAlbum,
  releaseTitle: string,
  archiveFiles: ReleaseFile[],
  audioMembers: Array<{ path: string; size: number; stored?: boolean }>
): string | null {
  if (album.tracks.length < 4 || archiveFiles.length === 0 || audioMembers.length > 1) return null;
  if (archiveFiles.some((file) => !Number.isFinite(file.size) || file.size <= 0 || file.sizeApproximate)) return null;
  const trackId = archiveSingleTrackOf(album, releaseTitle);
  const track = album.tracks.find((entry) => entry.id === trackId);
  if (!track || track.durationSec <= 0 || album.tracks.some((entry) => entry.durationSec <= 0)) return null;
  const albumSeconds = album.tracks.reduce((sum, entry) => sum + entry.durationSec, 0);
  if (track.durationSec * 3 > albumSeconds) return null;

  const member = audioMembers[0];
  if (member) {
    const memberTitle = parseTrackFilename(member.path, album.discCount).titleGuess;
    if (!member.stored || member.size <= 0 || normalizeText(memberTitle) !== normalizeText(track.title)) return null;
    // Compare with a track from this very archive, allowing the rest of the album to
    // compress to a quarter of its bytes per second before considering it too small.
    const archiveBytes = archiveFiles.reduce((sum, file) => sum + file.size, 0);
    const remainingBytes = archiveBytes - member.size;
    const estimatedRest = member.size * (albumSeconds - track.durationSec) / track.durationSec;
    if (remainingBytes < 0 || remainingBytes * 4 >= estimatedRest) return null;
  }
  // With no expanded member, the release name identifies the single. Its byte size
  // alone cannot distinguish a single from a quiet, mono, or low-bitrate album.
  return track.id;
}

/**
 * Build a structured TrackHint ({disc, number, title}) for archive-packed Usenet fallback
 * releases when release_files does not include expanded inner members (Issue #753).
 * Ether's archive engine uses release.track for fuzzy scene-track matching (nzb.MatchTrackIndex),
 * whereas release.fileHint requires an exact inner member path or basename.
 */
export function buildArchiveTrackHint(tr: CanonicalTrack): TrackHint {
  const cleaned = stripFeaturing(stripEditionSuffix(stripFeaturing(tr.title)))
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .trim();
  return {
    disc: tr.disc > 0 ? tr.disc : 1,
    number: tr.trackNumber,
    title: cleaned || tr.title.trim(),
  };
}

function buildTrackHintFromItem(item: KindItem): TrackHint | undefined {
  const fields = (item.fields || {}) as Record<string, unknown>;
  const hints = (item.hints || {}) as Record<string, unknown>;
  const disc = Number(fields.discNumber || hints.disc || 1) || 1;
  const number = Number(item.index || fields.trackNumber || hints.trackNumber || 0) || undefined;
  const rawTitle = String(item.title || "").trim();
  const cleaned = stripFeaturing(stripEditionSuffix(stripFeaturing(rawTitle)))
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .trim();
  const title = cleaned || rawTitle;
  if (!number && !title) return undefined;
  return { disc, number, title };
}

function normalizeConcertText(input: string): string {
  // Collapse dotted acronyms like "P.U.L.S.E." or "P. U. L. S. E." -> "PULSE" and "AC/DC" -> "ACDC"
  const collapsed = String(input || "")
    .replace(/\b(?:[A-Za-z]\.\s*){2,}[A-Za-z]\.?/g, (m) => m.replace(/[.\s]+/g, ""))
    .replace(/\bAC\s*\/\s*DC\b/gi, "ACDC")
    .replace(/\bS\s*&\s*M\b/gi, "SM");
  return normalizeText(collapsed);
}

export interface VideoQualityClassification {
  tier: VerifiedConcertRelease["qualityTier"];
  codec: string;
  mime: string;
  label: string;
  points: number;
}

/**
 * Classify video concert release quality from release title and verified video file extension.
 */
export function classifyVideoQuality(
  title: string,
  file?: ReleaseFile,
  pref: VideoQualityPreference = "uhd_preferred"
): VideoQualityClassification {
  const t = String(title || "");
  const fmt = file ? videoFormatOfPath(file.path) : null;
  const mime = fmt?.mime || (/\bmp4\b/i.test(t) ? "video/mp4" : "video/x-matroska");
  const codec =
    /\b(?:x265|h\.?265|hevc)\b/i.test(t)
      ? "HEVC"
      : /\bav1\b/i.test(t)
      ? "AV1"
      : /\b(?:x264|h\.?264|avc)\b/i.test(t)
      ? "H.264"
      : fmt?.container || "Video";

  const isUhd = /\b(?:2160p|4k|uhd)\b/i.test(t);
  const is1080 = /\b(?:1080p|1080i)\b/i.test(t);
  const is720 = /\b720p\b/i.test(t);
  const isRemux = /\b(?:bd)?remux\b/i.test(t);
  const isBluRay = /\b(?:blu-?ray|bdrip|brrip|bdmv)\b/i.test(t);
  const isWeb = /\b(?:web-?dl|webrip)\b/i.test(t);
  const isHdr = /\b(?:hdr10\+?|hdr|dolby\s*vision|\bdv\b)\b/i.test(t);
  const hasPremiumAudio = /\b(?:atmos|truehd|dts-?hd|ma\.?5\.1|lpcm|pcm|flac|5\.1)\b/i.test(t);

  let tier: VerifiedConcertRelease["qualityTier"];
  let resLabel: string;
  let points: number;

  if (isUhd) {
    tier = "uhd";
    resLabel = isHdr ? "4K HDR" : "4K";
    points = pref === "uhd_preferred" ? 108 : pref === "1080p_preferred" ? 96 : 94;
  } else if (is1080) {
    tier = "1080p";
    resLabel = "1080p";
    points = pref === "1080p_preferred" ? 104 : pref === "balanced" ? 102 : 96;
  } else if (is720) {
    tier = "720p";
    resLabel = "720p";
    points = pref === "balanced" ? 80 : 74;
  } else {
    tier = "sd";
    resLabel = /\bdvd\b/i.test(t) ? "DVD" : "SD";
    points = 52;
  }

  let srcLabel = "";
  if (isRemux) {
    srcLabel = "Remux";
    points += pref === "balanced" ? 2 : 7;
  } else if (isBluRay) {
    srcLabel = "BluRay";
    points += 5;
  } else if (isWeb) {
    srcLabel = "WEB-DL";
    points += pref === "balanced" ? 5 : 3;
  } else if (/\bhdtv\b/i.test(t)) {
    srcLabel = "HDTV";
  }

  if (isHdr && isUhd) points += 4;
  if (hasPremiumAudio) points += 4;

  const audioTag = /\batmos\b/i.test(t)
    ? "Atmos"
    : /\btruehd\b/i.test(t)
    ? "TrueHD"
    : /\bdts-?hd\b/i.test(t)
    ? "DTS-HD"
    : /\blpcm\b/i.test(t)
    ? "LPCM"
    : "";

  const labelParts = [resLabel, srcLabel, audioTag].filter(Boolean);
  return {
    tier,
    codec,
    mime,
    label: labelParts.join(" · ") || resLabel,
    points,
  };
}

const CONCERT_STOP_WORDS = new Set([
  "the",
  "and",
  "at",
  "in",
  "on",
  "of",
  "to",
  "a",
  "an",
  "by",
  "for",
  "film",
  "movie",
  "concert",
  "world",
  "extended",
  "cut",
  "edition",
]);

/**
 * Score how well a video indexer candidate matches a canonical concert film BEFORE probing file lists.
 */
export function preScoreConcertCandidate(
  candidate: SourceCandidate,
  concert: {
    artistName: string;
    title: string;
    year: number;
    filmedYear?: number;
    durationSec?: number;
    standaloneTitle?: boolean;
  },
  pref: VideoQualityPreference = "uhd_preferred",
  options?: { allowUnconfirmedTorrent?: boolean }
): { accepted: boolean; score: number; reasons: string[] } {
  const relTitle = String(candidate.title || "").trim();
  if (!relTitle) return { accepted: false, score: 0, reasons: ["empty candidate title"] };

  const rej = isRejectedConcertVideoRelease(relTitle);
  if (rej.rejected) {
    return { accepted: false, score: 0, reasons: [rej.reason || "rejected release"] };
  }

  const qual = classifyVideoQuality(relTitle, undefined, pref);
  const normRel = normalizeConcertText(relTitle);
  const relWords = new Set(normRel.split(/\s+/));

  const normArtist = normalizeConcertText(concert.artistName);
  const artistTokens = normArtist.split(/\s+/).filter((t) => t.length >= 2 && t !== "the" && t !== "and");
  let artistHits = 0;
  for (const tok of artistTokens) {
    if (relWords.has(tok) || normRel.includes(tok)) artistHits++;
  }
  const artistRatio = artistTokens.length > 0 ? artistHits / artistTokens.length : 1;

  // Build title variants: full title, primary clause before ":"/"-", prefix before "Live at/in/from",
  // and venue-suffix stripped form (e.g. "Live at Wembley Stadium" -> "live at wembley",
  // "P.U.L.S.E. Live at Earls Court" -> "pulse", "MTV Unplugged in New York" -> "mtv unplugged").
  const strippedTitle = stripEditionSuffix(concert.title);
  const titleCandidateSet = new Set<string>();
  const addVariant = (s: string) => {
    const n = normalizeConcertText(s);
    if (n.length >= 3) titleCandidateSet.add(n);
  };
  addVariant(strippedTitle);
  addVariant(strippedTitle.split(/[:\-–—]/)[0]);
  const beforeLive = strippedTitle.replace(/\s+\blive\s+(?:at|in|from)\b.*$/i, "").trim();
  if (beforeLive && beforeLive !== strippedTitle) addVariant(beforeLive);
  const beforeInCity = strippedTitle.replace(/\s+\bin\s+(?:new\s+york|london|paris|berlin|los\s+angeles|cinemas)\b.*$/i, "").trim();
  if (beforeInCity && beforeInCity !== strippedTitle) addVariant(beforeInCity);
  const noVenueType = strippedTitle.replace(/\s+\b(?:stadium|arena|theatre|theater|hall|ballroom|amphitheatre|park|festival|tour)\b$/i, "").trim();
  if (noVenueType && noVenueType !== strippedTitle) addVariant(noVenueType);
  const titleCandidates = Array.from(titleCandidateSet);

  let bestTitleRatio = 0;
  let exactPhraseHit = false;
  for (const candNorm of titleCandidates) {
    const rawToks = candNorm.split(/\s+/).filter((t) => t.length >= 2);
    const sigToks = rawToks.filter((t) => !CONCERT_STOP_WORDS.has(t));
    const toks = sigToks.length > 0 ? sigToks : rawToks;
    if (toks.length === 0) continue;
    let hits = 0;
    for (const tok of toks) {
      if (relWords.has(tok) || normRel.includes(tok)) hits++;
    }
    const r = hits / toks.length;
    if (r > bestTitleRatio) bestTitleRatio = r;
    if (candNorm.length >= 4 && normRel.includes(candNorm)) exactPhraseHit = true;
  }

  const reasons: string[] = [qual.label];

  // Distinctive standalone films (e.g. "Stop Making Sense 1984 2160p", "The Last Waltz 1978 1080p")
  // are frequently indexed without repeating the artist name in the release title.
  const standaloneMatched = Boolean(concert.standaloneTitle) && bestTitleRatio >= 0.85 && exactPhraseHit;
  if (!standaloneMatched) {
    if (artistRatio < 0.6) {
      return { accepted: false, score: 0.1, reasons: ["artist name mismatch"] };
    }
    if (bestTitleRatio < 0.55) {
      return { accepted: false, score: 0.2, reasons: ["concert title mismatch"] };
    }
  }

  let score = qual.points * 0.48 + (standaloneMatched ? 18 : artistRatio * 20) + bestTitleRatio * 26;
  if (exactPhraseHit) {
    score += 10;
    reasons.push("exact concert title");
  }

  // Year check against both release year and filmed year (±1 year tolerance).
  const targetYears = [concert.year, concert.filmedYear || 0].filter((y) => y > 1950);
  if (targetYears.length > 0) {
    const relYears = Array.from(relTitle.matchAll(/\b(19\d{2}|20\d{2})\b/g)).map((m) => Number(m[1]));
    if (relYears.length > 0) {
      let minDiff = 999;
      for (const ry of relYears) {
        for (const ty of targetYears) {
          minDiff = Math.min(minDiff, Math.abs(ry - ty));
        }
      }
      if (minDiff === 0) {
        score += 10;
        reasons.push("exact year");
      } else if (minDiff === 1) {
        score += 6;
      } else if (minDiff > 10 && !/\b(?:remaster|restored|imax|4k|uhd|anniversary|reissue)\b/i.test(relTitle)) {
        score -= 14;
      }
    }
  }

  // Size sanity check for full-length video concerts (120 MB .. 100 GB).
  if (candidate.size && candidate.size > 0) {
    const minBytes = 120 * 1024 * 1024;
    const maxBytes = 100 * 1024 * 1024 * 1024;
    if (candidate.size < minBytes || candidate.size > maxBytes) {
      return { accepted: false, score: 0.1, reasons: ["file size outside concert film range"] };
    }
  }

  const isUsenet = isUsenetCandidate(candidate);
  if (candidate.cached && !isUsenet) {
    score += 24;
    reasons.push("Debrid cached");
  } else if (isUsenet) {
    score += 6;
    reasons.push("Usenet");
  } else if (options?.allowUnconfirmedTorrent && (candidate.infoHash || candidate.magnet)) {
    const seeders = typeof candidate.seeders === "number" ? candidate.seeders : 0;
    if (seeders >= 20) {
      score += 10;
      reasons.push("Debrid fallback (well-seeded)");
    } else if (seeders >= 5) {
      score += 6;
      reasons.push("Debrid fallback (seeded)");
    } else if (seeders >= 1) {
      score += 3;
      reasons.push("Debrid fallback");
    } else {
      score -= 8;
      reasons.push("Debrid fallback (unconfirmed seeders)");
    }
  } else {
    score -= 40;
  }

  // Deprioritize raw disc ISO images when MKV/MP4 releases are available.
  if (/\b(?:iso|dvd-?r|bd-?r)\b/i.test(relTitle) && !/\b(?:mkv|mp4|x264|x265|hevc|remux)\b/i.test(relTitle)) {
    score -= 18;
  }

  return { accepted: true, score, reasons };
}

export interface ConcertFileMatchResult {
  matched: boolean;
  reason?: string;
  file?: ExpandedReleaseFile;
  quality: VideoQualityClassification;
}

/**
 * Pick the main playable video feature file from a candidate concert release's file list.
 * Expands archive inner members (f.members) when returned by release_files.
 * Rejects audio-only packs, ISO-only images, samples/extras, and multi-film anthologies.
 */
export function matchConcertReleaseFiles(
  releaseTitle: string,
  files: ReleaseFile[],
  pref: VideoQualityPreference = "uhd_preferred"
): ConcertFileMatchResult {
  const expanded = expandReleaseFiles(files);
  const baseQuality = classifyVideoQuality(releaseTitle, undefined, pref);
  const videoFiles = expanded
    .map((f) => ({ file: f, fmt: videoFormatOfPath(f.path) }))
    .filter((x): x is { file: ExpandedReleaseFile; fmt: NonNullable<ReturnType<typeof videoFormatOfPath>> } => {
      if (!x.fmt) return false;
      if (isConcertExtraOrSamplePath(x.file.path)) return false;
      if (x.file.size > 0 && x.file.size < 50 * 1024 * 1024) return false;
      return true;
    });

  if (videoFiles.length === 0) {
    return { matched: false, reason: "no playable video files in release", quality: baseQuality };
  }

  videoFiles.sort((a, b) => (b.file.size || 0) - (a.file.size || 0));
  const main = videoFiles[0];
  const totalBytes = videoFiles.reduce((acc, v) => acc + (v.file.size || 0), 0);
  const largeVideos = videoFiles.filter((v) => (v.file.size || 0) >= 250 * 1024 * 1024);

  // Reject multi-concert / TV season packs where no single main feature dominates.
  if (largeVideos.length >= 5 && totalBytes > 0 && (main.file.size || 0) / totalBytes < 0.45) {
    return { matched: false, reason: "multi-video pack with no single concert feature", quality: baseQuality };
  }

  const quality = classifyVideoQuality(releaseTitle, main.file, pref);
  return {
    matched: true,
    file: main.file,
    quality,
  };
}

interface SceneResolveTiming {
  cacheMs: number;
  catalogueMs: number;
  matchingMs: number;
  rankingMs: number;
}

export class AlbumResolver {
  private env: HostEnv;
  private cache: KVCache;
  private catalog: MusicCatalog;
  private settings: PluginSettings;
  private qobuz?: QobuzSource;
  private webdav?: WebDAVSource;
  /** Time left on the current /resolve call when Ether said so (X-Ether-Deadline), else undefined. */
  private callBudgetMs: number | undefined;
  private searchedAt?: number;
  readonly resolveTrace: string[] = [];
  /** The host refused a search of this call and it found nothing (see searchRefused). */
  private searchRefusedInCall = false;
  /** The last resolve() call ended refused (read by resolveHttp). */
  private lastCallRefused = false;

  constructor(
    env: HostEnv,
    cache: KVCache,
    catalog: MusicCatalog,
    settings: PluginSettings,
    qobuz?: QobuzSource,
    webdav?: WebDAVSource,
  ) {
    this.env = env;
    this.cache = cache;
    this.catalog = catalog;
    this.settings = settings;
    this.qobuz = qobuz;
    this.webdav = webdav;
  }

  /**
   * POST /ether/v1/kinds/music/resolve
   * Fast path: read cached verified album release from KV and emit this track's exact file (<2ms).
   * Cold path: run KV-checkpointed album resolution in bounded <=2.4s slices within Ether's 5s
   * interactive route budget (emitting { pending: true, retryInMs: 250 } only if additional file
   * probes are still needed). Never blocks on background WaitBackground gates.
   */
  private get releaseSources(): readonly ReleaseSource[] {
    return this.settings.releaseSources ?? DEFAULT_RELEASE_SOURCES;
  }

  private releasePriority(source: ReleaseSource): number {
    return this.releaseSources.indexOf(source);
  }

  // Keep in-progress work and negative cache entries from one source
  // selection from hiding results after the owner changes that selection.
  private releaseKey(key: string): string {
    const order = this.releaseSources.join(",");
    return order === DEFAULT_RELEASE_SOURCES.join(",") ? key : `${key}:sources:${order}`;
  }

  resolve(req: KindResolveRequest, budgetMs?: number): KindResolveResponse {
    this.lastCallRefused = false;
    this.searchRefusedInCall = false;
    this.searchedAt = undefined;
    const res = this.resolveCall(req, budgetMs);
    if (res.sources.length) this.env.log("info", `music-play item=${req.item.id} searchEndMs=${this.searchedAt ?? "none"} choiceEndMs=${this.env.now()}`);
    if (!this.searchRefusedInCall || res.sources.length > 0) return res;
    // The host refused a search of this call (an unattended one) and nothing else answered:
    // whatever this call concluded is no verdict. Nothing was remembered; say "not yet".
    this.lastCallRefused = true;
    this.env.log("debug", `resolve: ${String(req.item?.id || "")} a search was refused by the host (unattended); answering preparing, nothing remembered`);
    return { pending: true, retryInMs: Math.max(res.pending ? res.retryInMs ?? 0 : 0, REFUSED_RETRY_MS), sources: [] };
  }

  /**
   * The HTTP answer of /resolve. Ether polls a 200 "pending" answer for its whole call budget, but
   * returns a status >= 400 at once and turns a 404 with pending:true into "preparing". A call whose
   * search the host refused therefore answers 404 with the pending body; everything else is 200.
   */
  resolveHttp(req: KindResolveRequest, budgetMs?: number): { status: number; body: KindResolveResponse } {
    const body = this.resolve(req, budgetMs);
    if (this.lastCallRefused && body.pending) return { status: 404, body };
    return { status: 200, body };
  }

  private resolveCall(req: KindResolveRequest, budgetMs?: number): KindResolveResponse {
    this.callBudgetMs = budgetMs;
    this.resolveTrace.length = 0;
    const item = req.item;
    if (!item || !item.id) return { sources: [] };

    const configured = this.settings.playbackSources ?? DEFAULT_PLAYBACK_SOURCES;
    if (item.level === "concert" || item.id.startsWith("co-")) {
      return configured.includes("releases") && this.releaseSources.some((source) => source !== "plugin")
        ? this.resolveConcert(req)
        : { sources: [] };
    }

    const excluded = new Set((Array.isArray(req.client?.exclude) ? req.client.exclude : []).map(String));
    const skipWebDAV = excluded.delete(WebDAVSource.id);
    const skipDuplicate = excluded.delete(WebDAVSource.duplicateId);
    const skipQobuz = excluded.delete("qobuz");
    const hostRefused = hostRefusedIds(req);
    if ((skipWebDAV && hostRefused.has(WebDAVSource.id)) ||
      (skipDuplicate && hostRefused.has(WebDAVSource.duplicateId))) {
      this.webdav?.noteRefusedPlayback(String(item.parentId || item.hints?.albumId || ""));
    }

    // Scene-FTP can be retried explicitly when Ether opens a saved source ID.
    // Preserve the configured order of its fallbacks, including Qobuz.
    const requestedDirect =
      req.source === "qobuz"
        ? "qobuz"
        : req.source === WebDAVSource.id || req.source === WebDAVSource.duplicateId
          ? "webdav"
          : undefined;
    const order = requestedDirect === "webdav"
      ? (["webdav", ...configured.filter((source) => source !== "webdav")] as const)
        .filter((source) => configured.includes(source))
      : requestedDirect === "qobuz"
        ? (["qobuz", "releases"] as const).filter((source) => configured.includes(source))
        : configured;
    let empty: KindResolveResponse = { sources: [] };
    let sceneRetryAt: number | undefined;
    let sceneSkipReason: string | undefined;
    const withSceneSkip = (response: KindResolveResponse): KindResolveResponse => {
      if (!sceneSkipReason) return response;
      if (sceneRetryAt === undefined) return { ...response, reason: sceneSkipReason };
      const ttlSec = Math.max(1, Math.ceil((sceneRetryAt - this.env.now()) / 1000));
      return {
        ...response,
        reason: sceneSkipReason,
        ttlSec: response.ttlSec ? Math.min(response.ttlSec, ttlSec) : ttlSec,
      };
    };
    for (const source of order) {
      if (source === "webdav") {
        const normal = !skipWebDAV && (!req.source || req.source === WebDAVSource.id);
        const duplicate = !skipDuplicate && (!req.source || req.source === WebDAVSource.duplicateId);
        const startedAt = this.env.now();
        if ((normal || duplicate) && item.level === "track" && this.webdav?.start(budgetMs)) {
          const startMs = this.env.now() - startedAt;
          const timing: SceneResolveTiming = { cacheMs: 0, catalogueMs: 0, matchingMs: 0, rankingMs: 0 };
          const sources = this.resolveWebDAV(item, this.webdav, normal, duplicate, timing);
          const totalMs = this.env.now() - startedAt;
          const otherMs = Math.max(0, totalMs - startMs - this.webdav.sessionMs - this.webdav.searchMs -
            this.webdav.searchProcessingMs - this.webdav.folderListingMs - this.webdav.listingProcessingMs -
            timing.cacheMs - timing.catalogueMs - timing.rankingMs - timing.matchingMs);
          this.resolveTrace.push(
            `Scene-FTP resolve took ${totalMs} ms, search ${this.webdav.searchMs} ms, ` +
              `PROPFIND ${this.webdav.folderListingMs} ms in ${this.webdav.folderListingRequests} requests. ` +
              `Start ${startMs} ms (credentials ${this.webdav.credentialMs} ms), session ${this.webdav.sessionMs} ms, ` +
              `cache ${timing.cacheMs} ms, catalogue ${timing.catalogueMs} ms, matching ${timing.matchingMs} ms, ranking ${timing.rankingMs} ms, ` +
              `search decode ${this.webdav.searchProcessingMs} ms, listing decode/cache ${this.webdav.listingProcessingMs} ms, other ${otherMs} ms.`,
          );
          if (this.webdav.chosenFolder) this.resolveTrace.push(this.webdav.chosenFolder);
          if (sources.length) return { sources, ttlSec: 60 };
          const backoff = this.webdav.feedLookupBackoff;
          const missingUntil = this.webdav.missingFolderUntil;
          if (backoff?.stage === -1 && !missingUntil) {
            return { pending: true, retryInMs: Math.max(1, backoff.retryAt - this.env.now()), sources: [] };
          }
          sceneRetryAt = backoff?.retryAt ?? this.webdav.searchRetryAt;
          if (missingUntil) sceneRetryAt = Math.min(sceneRetryAt ?? missingUntil, missingUntil);
          sceneSkipReason = this.webdav.searchSkipReason ?? (missingUntil
            ? "Scene-FTP was skipped because it could not find the release folder."
            : backoff ? "Scene-FTP was skipped because its search is temporarily unavailable." : undefined);
          if (sceneSkipReason) this.resolveTrace.push(sceneSkipReason);
        }
      } else if (source === "qobuz") {
        if (!skipQobuz && item.level === "track" &&
          (!req.source || req.source === "qobuz" || requestedDirect === "webdav")) {
          const startedAt = this.env.now();
          const match = this.qobuz?.resolve(item, this.settings.qobuzQuality ?? "best");
          this.resolveTrace.push(`Qobuz resolve took ${this.env.now() - startedAt} ms.`);
          if (match) return withSceneSkip({ sources: [match] });
        }
      } else if (this.releaseSources.length) {
        const startedAt = this.env.now();
        const response = this.resolveTrackReleases(item, excluded, hostRefused);
        this.resolveTrace.push(`Music release resolve took ${this.env.now() - startedAt} ms.`);
        if (response.pending || response.sources.length || req.source) return withSceneSkip(response);
        empty = response;
      }
    }
    return withSceneSkip(empty);
  }

  private resolveTrackReleases(
    item: KindResolveRequest["item"],
    excluded: Set<string>,
    hostRefused: Set<string>,
  ): KindResolveResponse {
    const hints = (item.hints || {}) as Record<string, unknown>;
    const albumId = String(item.parentId || hints.albumId || "");
    if (!albumId) return { sources: [] };

    const ttl = (record: CachedAlbumResolution, seconds: number) => record.releases.every(r => r.partial)
      ? Math.max(1, Math.ceil((record.resolvedAt + ALBUM_RETRY_MS - this.env.now()) / 1000)) : seconds;
    const cached = this.cachedAlbum(albumId);
    if (cached) {
      if (cached.negative) {
        return this.resolveRecording(item, excluded, this.negativeResponseTtlSec(cached), hostRefused);
      }
      const sources = this.buildTrackSources(item, cached.releases, excluded);
      if (sources.length > 0) {
        return { sources: this.withSecondSource(sources, cached.releases), ttlSec: ttl(cached, 3600) };
      }
      // If every cached release was excluded on failover, invalidate & re-resolve.
      if (excluded.size > 0) {
        // Ether itself refused the copies (not the listener asking for another version): keep
        // the record and answer at once. Ether's re-ask has about 3 s and cannot poll.
        const refusedAnswer = this.refusedCopiesAnswer(
          item,
          cached.releases,
          excluded,
          hostRefused,
          `sq_v2:${albumId}:`,
        );
        if (refusedAnswer) return refusedAnswer;
        this.cache.delete(this.releaseKey(albumCacheKey(albumId)));
        this.cache.delete(this.releaseKey(`alb_rel_v6:${albumId}`));
        this.cache.delete(this.releaseKey(albumStageKey(albumId)));
      } else {
        // The album was found but not this song on it: look for the song on its other releases.
        return this.resolveRecording(item, excluded, ttl(cached, NEGATIVE_RESPONSE_EMPTY_TTL_SEC));
      }
    }

    const retryKey = this.releaseKey(`alb_retry:${albumId}:${item.id}`);
    const retryAt = this.cache.get<number>(retryKey);
    if (retryAt && retryAt > this.env.now()) {
      return this.resolveRecording(item, excluded, Math.max(1, Math.ceil((retryAt - this.env.now()) / 1000)), hostRefused);
    }

    const step = this.stepResolveAlbum(albumId, item, excluded, RESOLVE_STEP_BUDGET_MS, true);
    if (!step.done) {
      return {
        pending: true,
        retryInMs: step.retryInMs ?? 250,
        sources: [],
      };
    }
    if (step.inconclusive) {
      this.cache.set(retryKey, this.env.now() + ALBUM_RETRY_MS, ALBUM_RETRY_MS);
      return { pending: true, retryInMs: 250, sources: [] };
    }

    const fresh = this.cache.get<CachedAlbumResolution>(this.releaseKey(albumCacheKey(albumId)));
    if (!fresh || fresh.releases.length === 0) {
      return this.resolveRecording(
        item,
        excluded,
        fresh ? this.negativeResponseTtlSec(fresh) : NEGATIVE_RESPONSE_EMPTY_TTL_SEC,
      );
    }
    const sources = this.buildTrackSources(item, fresh.releases, excluded);
    if (sources.length === 0) return this.resolveRecording(item, excluded, ttl(fresh, NEGATIVE_RESPONSE_EMPTY_TTL_SEC));
    return { sources: this.withSecondSource(sources, fresh.releases), ttlSec: ttl(fresh, 3600) };
  }

  private resolveWebDAV(
    item: KindItem,
    webdav: WebDAVSource,
    normal: boolean,
    duplicate: boolean,
    timing: SceneResolveTiming,
  ): PlayableSource[] {
    const albumId = String(item.parentId || item.hints?.albumId || "");
    if (!albumId) return [];
    const pref = this.settings.qualityPreference;
    const selection = `v2:${pref}:${Number(normal)}:${Number(duplicate)}`;
    const cacheAt = this.env.now();
    const cachedFolders = webdav.cachedAlbumFolders(albumId, selection);
    const verified = webdav.cachedTrackSources(cachedFolders, item.id);
    timing.cacheMs += this.env.now() - cacheAt;
    if (verified.length) return verified;

    const albumAt = this.env.now();
    let album = this.cache.get<CanonicalAlbum>(`album_v2:${albumId}`);
    timing.cacheMs += this.env.now() - albumAt;
    if (!album?.tracks.length) {
      const catalogId = Number(item.hints?.deezerAlbumId) || parseNumericId(albumId, "al-");
      if (catalogId <= 0) return [];
      const catalogueAt = this.env.now();
      try {
        album = this.catalog.loadCanonicalAlbum(catalogId, { deadlineMs: catalogueAt + 400 });
      } catch {
        return [];
      } finally {
        timing.catalogueMs += this.env.now() - catalogueAt;
      }
    }
    const track = album?.tracks.find((candidate) => candidate.id === item.id);
    if (!album || !track) return [];
    type Folder = ReturnType<WebDAVSource["folders"]>[number];
    const attempted = new Set<string>();
    const sameRelease = (folder: Folder) => folder.path.replace(/-FTP\/$/i, "/");
    const isDuplicate = (folder: Folder) => /-FTP$/i.test(folder.title);
    const matchFolders = (paths: Folder[]): PlayableSource[] => {
      const rankAt = this.env.now();
      const ranked = [...new Map(paths.map((folder) => [folder.path, folder])).values()]
        .filter((folder) => !attempted.has(folder.path) && (isDuplicate(folder) ? duplicate : normal))
        .map((folder) => ({
          folder,
          ...preScoreAlbumCandidate({ title: folder.title.replace(/-FTP$/i, "") }, album, "flac_preferred"),
        }))
        .filter((candidate) => candidate.accepted)
        .sort((a, b) => Number(webdav.isLosslessFolder(b.folder)) - Number(webdav.isLosslessFolder(a.folder)) ||
          b.score - a.score ||
          sameRelease(a.folder).localeCompare(sameRelease(b.folder)) ||
          Number(isDuplicate(a.folder)) - Number(isDuplicate(b.folder)));
      timing.rankingMs += this.env.now() - rankAt;

      const lossy: PlayableSource[] = [];
      const lossyFolders: VerifiedSceneFolder[] = [];
      const hasLosslessCandidates = ranked.some(({ folder }) => webdav.isLosslessFolder(folder));
      for (let start = 0; start < ranked.length;) {
        const first = ranked[start].folder;
        const next = ranked[start + 1]?.folder;
        if (lossy.length && !webdav.isLosslessFolder(first)) break;
        if (pref === "lossless_only" && !webdav.isLosslessFolder(first)) break;
        // Check two release folders at most, and defer MP3 until the lossless tier misses.
        const batch = next && webdav.isLosslessFolder(first) === webdav.isLosslessFolder(next)
          ? [first, next] : [first];
        start += batch.length;
        const cachedAt = this.env.now();
        const cached = batch.map((folder) => webdav.cachedFiles(folder));
        timing.cacheMs += this.env.now() - cachedAt;
        const listed = webdav.listFiles(batch.filter((_, i) => cached[i] === undefined));
        let listedIndex = 0;
        const lossless: PlayableSource[] = [];
        const verifiedFolders: VerifiedSceneFolder[] = [];
        let chosen: Folder | undefined;
        for (const [i, folder] of batch.entries()) {
          attempted.add(folder.path);
          const files = cached[i] ?? listed[listedIndex++];
          const matchAt = this.env.now();
          for (const flac of [true, false]) {
            if (!flac && (pref === "lossless_only" || lossless.length)) break;
            const audio = files.filter((file) => /\.flac$/i.test(file.path) === flac);
            if (!audio.length) continue;
            const match = matchAlbumReleaseFiles(album, folder.title, audio, pref, { allowIncomplete: true });
            const mapped = match.tracks[item.id];
            const index = match.matched && (!match.partial || (mapped?.confidence ?? 0) >= 0.7)
              ? mapped?.fileIndex : undefined;
            if (index === undefined && flac) this.resolveTrace.push(
              `Scene-FTP FLAC folder ${folder.title}: ${match.matched ? "listing has no match for the requested track" : match.reason}.`,
            );
            if (index === undefined || !files[index]) continue;
            const source = webdav.source(files[index], track.durationSec, isDuplicate(folder));
            if (flac && chosen && sameRelease(chosen) !== sameRelease(folder)) break;
            const verifiedTracks: VerifiedSceneFolder["tracks"] = {};
            for (const canonical of album.tracks) {
              const mapped = match.tracks[canonical.id];
              const index = mapped?.fileIndex;
              if (index === undefined || !files[index] || (match.partial && (mapped.confidence ?? 0) < 0.7)) continue;
              verifiedTracks[canonical.id] = {
                index, path: files[index].path, size: files[index].size, durationSec: canonical.durationSec,
              };
            }
            const verified = { ...folder, tracks: verifiedTracks };
            if (flac) {
              chosen ??= folder;
              lossless.push(source);
              verifiedFolders.push(verified);
            } else if (!lossy.length || sameRelease(lossyFolders[0]) === sameRelease(folder)) {
              if (!lossy.length) webdav.chooseFolder(folder, "matched MP3 after checking lossless candidates");
              if (!lossy.some((candidate) => candidate.id === source.id)) {
                lossy.push(source);
                lossyFolders.push(verified);
              }
            }
            break;
          }
          if (!files.length && webdav.isLosslessFolder(folder)) {
            this.resolveTrace.push(`Scene-FTP FLAC folder ${folder.title}: no usable listing.`);
          }
          timing.matchingMs += this.env.now() - matchAt;
        }
        if (chosen) {
          const cacheAt = this.env.now();
          webdav.rememberAlbumFolders(albumId, selection, verifiedFolders);
          timing.cacheMs += this.env.now() - cacheAt;
          webdav.chooseFolder(chosen, "matched FLAC");
          return lossless;
        }
      }
      if (lossy.length && !hasLosslessCandidates && !webdav.feedLookupBackoff) {
        const cacheAt = this.env.now();
        webdav.rememberAlbumFolders(albumId, selection, lossyFolders);
        timing.cacheMs += this.env.now() - cacheAt;
      }
      return lossy;
    };

    const fromFeed = matchFolders([...cachedFolders, ...webdav.folders(album)]);
    if (fromFeed.length || !webdav.feedLookupBackoff) return fromFeed;
    const legacy = matchFolders(webdav.legacyFolders(album));
    if (legacy.length) return legacy;
    const searchBudget = webdav.searchBudgetMs();
    if (searchBudget < 300) return [];
    const query = indexerQueryText(`${album.artistName} ${album.title}`);
    if (!query) return [];
    const { candidates } = this.runMemoizedIndexerSearch(
      `scene-ftp:${album.id}`,
      query,
      this.settings.newznabCategories,
      searchBudget,
      true,
      undefined,
      false,
    );
    return matchFolders(
      webdav.foldersFromReleaseNames(candidates.flatMap((candidate) => candidate.title ? [candidate.title] : [])),
    );
  }

  /**
   * One song whose album gave no playable copy of it: find it on another release that carries
   * the same recording (by ISRC: a single, an EP, another edition, a compilation), one release per
   * slice through the same staged album resolver, and remember the answer per recording so every
   * album holding that song plays it. Without an ISRC the album's answer stands.
   */
  private knownRecording(item: KindItem, album?: CanonicalAlbum): string | undefined {
    return recordingOf(String(item.hints?.isrc ?? "")) ||
      recordingOf(item.recording?.replace(/^isrc:/i, "")) ||
      recordingOf(String(item.fields?.isrc ?? "")) ||
      recordingOf(album?.tracks.find((track) => track.id === item.id)?.isrc) ||
      recordingOf(this.cache.get<string>(`track_isrc:${item.id}`) ?? undefined);
  }

  private resolveRecording(
    item: KindItem,
    excluded: Set<string>,
    emptyTtlSec: number,
    hostRefused: Set<string> = new Set()
  ): KindResolveResponse {
    const startMs = this.env.now();
    const hints = item.hints || {};
    const albumId = String(item.parentId || hints.albumId || "");
    const album = albumId ? this.cache.get<CanonicalAlbum>(`album_v2:${albumId}`) : null;
    const albumTitle = String(hints.albumTitle || item.fields?.albumTitle || album?.title || "");
    let recording = this.knownRecording(item, album ?? undefined);
    if (!recording) {
      const track = album?.tracks.find((candidate) => candidate.id === item.id);
      const deezerId = Number(hints.deezerTrackId) || track?.deezerTrackId || parseNumericId(item.id, "tr-");
      const triedDeezer = `track_isrc_deezer_retry:${item.id}`;
      const triedMusicBrainz = `track_isrc_mb_retry:${item.id}`;
      if (deezerId > 0 && !this.cache.get<boolean>(triedDeezer)) {
        recording = recordingOf(this.catalog.deezerTrackIsrc(deezerId));
        this.cache.set(triedDeezer, true, ALBUM_RETRY_MS);
      } else if (!this.cache.get<boolean>(triedMusicBrainz)) {
        const looked = this.catalog.musicBrainzTrackIsrc({
          title: item.title,
          artist: String(hints.trackArtistName || track?.artistName || hints.artistName || item.fields?.artistName || ""),
          album: albumTitle,
          durationSec: Number(hints.durationSec || track?.durationSec || item.fields?.duration || 0),
        });
        if (looked.status === "busy") return { pending: true, retryInMs: 1200, sources: [] };
        if (looked.status === "ok") recording = recordingOf(looked.isrc);
        else {
          this.cache.set(triedMusicBrainz, true, ALBUM_RETRY_MS);
          return { sources: [], ttlSec: Math.min(emptyTtlSec, ALBUM_RETRY_MS / 1000) };
        }
      } else {
        return { sources: [], ttlSec: Math.min(emptyTtlSec, ALBUM_RETRY_MS / 1000) };
      }
      if (recording) this.cache.set(`track_isrc:${item.id}`, recording.slice("isrc:".length), 30 * 24 * HOUR_MS);
      return { pending: true, retryInMs: 250, sources: [] };
    }
    const isrc = recording.slice("isrc:".length);
    const recId = `rec-${isrc}`;
    const done = this.cachedAlbum(recId);
    if (done) {
      if (done.negative) return { sources: [], ttlSec: Math.min(emptyTtlSec, this.negativeResponseTtlSec(done)) };
      const sources = this.buildTrackSources(item, releasesForItem(done.releases, item.id), excluded);
      if (sources.length > 0) return { sources, ttlSec: 3600 };
      if (excluded.size === 0) return { sources: [], ttlSec: emptyTtlSec };
      const refusedAnswer = this.refusedCopiesAnswer(item, releasesForItem(done.releases, item.id), excluded, hostRefused, `sq_v2:${recId}-`, false);
      if (refusedAnswer) return refusedAnswer;
      this.cache.delete(this.releaseKey(albumCacheKey(recId)));
      this.cache.delete(this.releaseKey(`alb_rel_v6:${recId}`));
    }
    let plan = this.cache.get<RecordingPlan>(this.releaseKey(recordingPlanKey(isrc)));
    if (!plan) {
      const looked = this.catalog.recordingReleases(isrc);
      if (looked.status === "busy") return { pending: true, retryInMs: 1200, sources: [] };
      const candidates = looked.status === "ok" ? pickRecordingReleases(looked.releases, albumTitle) : [];
      if (candidates.length === 0) {
        return { sources: [], ttlSec: emptyTtlSec };
      }
      plan = { candidates, idx: 0 };
      this.cache.set(this.releaseKey(recordingPlanKey(isrc)), plan, ALBUM_CACHE_TTL_MS);
      if (this.env.now() - startMs >= 900) return { pending: true, retryInMs: 250, sources: [] };
    }
    const cand = plan.candidates[plan.idx];
    const synthId = `${recId}-${plan.idx}`;
    if (!this.cache.get<CanonicalAlbum>(`album_v2:${synthId}`)) {
      this.cache.set(`album_v2:${synthId}`, this.recordingAlbum(synthId, item, cand), ALBUM_CACHE_TTL_MS);
    }
    this.env.log("info", `resolve-recording: ${recording} "${item.title}" try ${plan.idx + 1}/${plan.candidates.length} "${cand.artistName} - ${cand.title}" (${cand.releaseType})`);
    const step = this.stepResolveAlbum(synthId, item, excluded, RESOLVE_STEP_BUDGET_MS, true);
    if (!step.done) return { pending: true, retryInMs: step.retryInMs ?? 250, sources: [] };
    const fresh = this.cache.get<CachedAlbumResolution>(this.releaseKey(albumCacheKey(synthId)));
    if (fresh && !fresh.negative && fresh.releases.length > 0) {
      this.cache.set(this.releaseKey(albumCacheKey(recId)), fresh, ALBUM_CACHE_TTL_MS);
      this.cache.delete(this.releaseKey(recordingPlanKey(isrc)));
      const sources = this.buildTrackSources(item, releasesForItem(fresh.releases, item.id), excluded);
      if (sources.length > 0) return { sources, ttlSec: 3600 };
    }
    plan.incomplete ||= step.inconclusive || !fresh?.negative;
    plan.idx++;
    if (plan.idx >= plan.candidates.length) {
      this.cache.delete(this.releaseKey(recordingPlanKey(isrc)));
      if (!plan.incomplete) this.rememberRecordingMiss(recId);
      return { sources: [], ttlSec: plan.incomplete ? Math.min(emptyTtlSec, ALBUM_RETRY_MS / 1000) : emptyTtlSec };
    }
    this.cache.set(this.releaseKey(recordingPlanKey(isrc)), plan, ALBUM_CACHE_TTL_MS);
    return { pending: true, retryInMs: 250, sources: [] };
  }

  /**
   * Ether refused every copy this record holds for the track (`client.host_refused`, a subset of
   * `client.exclude`; Ether 0.3.30 and later). Resolving the album again cannot finish inside the
   * few seconds Ether gives its same-press re-ask, so keep the record and answer at once: another
   * copy the recording memo already holds (any album's copy of the same recording), else an empty
   * answer. Returns null, so the usual re-resolve runs exactly as before, when:
   * - there is no host_refused (an older host, or the listener asked for another version);
   * - the listener's own exclusions alone already leave no copy of the track;
   * - an unprobed candidate of an earlier search is still remembered: the usual path offers it
   *   from that search memo without a new indexer search;
   * - the call has time to spare (X-Ether-Deadline more than 3.5 s away, or no such header): the
   *   usual path may find another copy, and it never returns an excluded id.
   */
  private refusedCopiesAnswer(
    item: KindItem,
    releases: VerifiedAlbumRelease[],
    excluded: Set<string>,
    hostRefused: Set<string>,
    searchMemoPrefix: string,
    readRecordingMemo = true
  ): KindResolveResponse | null {
    if (hostRefused.size === 0) return null;
    const recording = readRecordingMemo ? this.knownRecording(item) : undefined;
    const memo = recording ? this.cachedAlbum(`rec-${recording.slice("isrc:".length)}`) : null;
    const memoReleases = memo && !memo.negative ? releasesForItem(memo.releases, item.id) : [];
    const ownExcluded = new Set(Array.from(excluded).filter((id) => !hostRefused.has(id)));
    if (
      this.buildTrackSources(item, releases, ownExcluded).length === 0 &&
      this.buildTrackSources(item, memoReleases, ownExcluded).length === 0
    ) {
      return null;
    }
    const sources = this.buildTrackSources(item, memoReleases, excluded);
    if (sources.length > 0) {
      this.env.log("debug", `host-refused ${item.id}: answering ${sources.length} other known copies`);
      return { sources, ttlSec: 3600 };
    }
    // A press with time to spare (or a host that does not say) searches as before: it may find
    // another copy. Only the host's short same-press re-ask cannot wait for that.
    if (this.callBudgetMs === undefined || this.callBudgetMs > HOST_REFUSED_SHORT_BUDGET_MS) return null;
    if (this.hasRememberedCandidate(searchMemoPrefix, excluded)) return null;
    this.env.log("debug", `host-refused ${item.id}: no other known copy, answering empty (short call, no new search)`);
    return { sources: [], ttlSec: HOST_REFUSED_EMPTY_TTL_SEC };
  }

  /** The source a record copy comes from: the plugin that answered it, "usenet" or "debrid". Two copies of one source tend to fail the same way. */
  private sourceKeyOf(rel: VerifiedAlbumRelease): string {
    if (rel.sourceKind === "plugin") return `plg:${rel.candidate?.pluginRelease?.plugin || rel.candidate?.indexer || "?"}`;
    return rel.sourceKind;
  }

  /**
   * An answer from the album's record leads with its best copy and moves the best verified copy of a different source
   * (Usenet beside a source plugin, or another plugin) up to second place, so Ether can fail over to it without asking
   * again. Every other copy keeps its order after that. Archive and unconfirmed Debrid guesses never take the second place.
   */
  private withSecondSource(sources: PlayableSource[], releases: VerifiedAlbumRelease[]): PlayableSource[] {
    if (sources.length < 2) return sources;
    const relOf = (s: PlayableSource) => releases.find((r) => r.releaseId === s.id);
    const first = relOf(sources[0]);
    if (!first) return sources;
    const firstKey = this.sourceKeyOf(first);
    const isFullVerified = (r: VerifiedAlbumRelease) =>
      !r.partial && !r.isArchiveFallback && !r.isUnconfirmedDebridFallback;
    const idx = sources.findIndex((s, i) => {
      const r = i > 0 ? relOf(s) : undefined;
      if (!r || r.isArchiveFallback || r.isUnconfirmedDebridFallback || this.sourceKeyOf(r) === firstKey) {
        return false;
      }
      // Never promote a partial copy ahead of a full verified release.
      if (r.partial && sources.slice(1, i).some((prev) => {
        const pr = relOf(prev);
        return !!pr && isFullVerified(pr);
      })) {
        return false;
      }
      return true;
    });
    if (idx < 0) return sources;
    this.env.log("debug", `resolve: second copy from another source: ${sources[0].id} then ${sources[idx].id}`);
    return [sources[0], sources[idx], ...sources.slice(1).filter((_, i) => i + 1 !== idx)];
  }

  /** True when a finished search of this entity still remembers a candidate that is not excluded. */
  private hasRememberedCandidate(searchMemoPrefix: string, excluded: Set<string>): boolean {
    let keys: string[] = [];
    try {
      keys = this.env.kv.list(searchMemoPrefix);
    } catch (err) {
      rethrowHostFault(err);
    }
    for (const key of keys) {
      if (key.endsWith(":job")) continue;
      const memo = this.cache.get<SearchQueryMemo>(key, { fresh: true });
      if (memo?.status !== "done" || !memo.candidates?.length) continue;
      const [, albumId] = key.split(":", 2);
      const album = this.cache.get<CanonicalAlbum>(`album_v2:${albumId}`);
      if (!album) continue;
      if (memo.candidates.some((cand) => {
        if (excluded.has(candidateRefOf(cand))) return false;
        const unconfirmedTorrent = !cand.cached && !isUsenetCandidate(cand) && !isPluginCandidate(cand);
        if (unconfirmedTorrent && !cand.infoHash && !cand.magnet) return false;
        const pre = preScoreAlbumCandidate(cand, album, this.settings.qualityPreference, {
          allowUnconfirmedTorrent: unconfirmedTorrent,
        });
        return pre.accepted && (!unconfirmedTorrent || pre.score >= 45);
      })) return true;
    }
    return false;
  }

  private rememberRecordingMiss(recId: string): void {
    const now = this.env.now();
    const record: CachedAlbumResolution = { albumId: recId, resolvedAt: now, expiresAt: now + NEGATIVE_UNMATCHED_CACHE_TTL_MS, releases: [], negative: true, completedSearch: true };
    this.cache.set(this.releaseKey(albumCacheKey(recId)), record, NEGATIVE_UNMATCHED_CACHE_TTL_MS);
  }

  /** The one-song "album" searched for on another release of its recording. */
  private recordingAlbum(id: string, item: KindItem, cand: RecordingPlan["candidates"][number]): CanonicalAlbum {
    const hints = (item.hints || {}) as Record<string, unknown>;
    const artistName = cand.artistName || String(hints.trackArtistName || hints.artistName || "");
    return {
      id,
      deezerAlbumId: 0,
      artistId: `ar-${Number(hints.deezerArtistId) || 0}`,
      deezerArtistId: Number(hints.deezerArtistId) || 0,
      artistName,
      title: cand.title,
      releaseDate: "",
      year: cand.year,
      releaseType: cand.releaseType,
      genres: [],
      label: "",
      fans: 0,
      durationSec: Number(hints.durationSec || 0),
      trackCount: 1,
      discCount: 1,
      coverXL: "",
      coverBig: "",
      curation: [],
      tracks: [{
        id: item.id,
        deezerTrackId: Number(hints.deezerTrackId) || 0,
        title: item.title,
        disc: 1,
        trackNumber: 0,
        durationSec: Number(hints.durationSec || item.fields?.duration || 0),
        explicit: false,
        isrc: String(hints.isrc || "") || undefined,
        artistName: String(hints.trackArtistName || artistName),
      }],
      recordingTarget: { releaseTrackCount: cand.trackCount },
    };
  }

  /**
   * POST /ether/job/resolve-album
   * Completes album resolution in one pass when invoked as a job.
   */
  runAlbumResolveJob(req: KindResolveRequest): { done: boolean; albumId?: string; verifiedCount: number } {
    this.searchRefusedInCall = false;
    const item = req.item;
    if (
      !item ||
      !this.releaseSources.length ||
      !(this.settings.playbackSources ?? DEFAULT_PLAYBACK_SOURCES).includes("releases")
    ) {
      return { done: true, verifiedCount: 0 };
    }

    const hints = (item.hints || {}) as Record<string, unknown>;
    const albumId = String(item.parentId || hints.albumId || "");
    if (!albumId) return { done: true, verifiedCount: 0 };

    const excluded = new Set(
      (Array.isArray(req.client?.exclude) ? req.client!.exclude : []).map((s) => String(s))
    );

    const existing = this.cachedAlbum(albumId);
    if (existing && (existing.negative || excluded.size === 0)) {
      return { done: true, albumId, verifiedCount: existing.releases.length };
    }

    // Never run usenet_check during background/scheduled jobs (Ether enforces on-demand only).
    const step = this.stepResolveAlbum(albumId, item, excluded, 60_000, false);
    return { done: step.done, albumId, verifiedCount: step.verifiedCount };
  }

  private forgetPartialSearch(albumId: string): void {
    for (const key of this.env.kv.list(`sq_v2:${albumId}:`)) {
      if (this.cache.get<SearchQueryMemo>(key, { fresh: true })?.status === "done") this.cache.delete(key);
    }
  }

  private cachedAlbum(albumId: string): CachedAlbumResolution | null {
    const current = this.cache.get<CachedAlbumResolution>(this.releaseKey(albumCacheKey(albumId)));
    if (current && this.canReuseResolution(current) && this.usableAlbum(current)) return current;
    const legacy = this.cache.get<CachedAlbumResolution>(this.releaseKey(`alb_rel_v6:${albumId}`));
    return legacy && !legacy.negative && legacy.releases.length > 0 && this.usableAlbum(legacy) ? legacy : null;
  }

  private usableAlbum(record: CachedAlbumResolution): boolean {
    if (this.env.now() - record.resolvedAt < ALBUM_RETRY_MS || !record.releases.length || !record.releases.every(r => r.partial)) return true;
    this.forgetPartialSearch(record.albumId);
    return false;
  }

  private canReuseResolution(cached: { negative?: boolean; completedSearch?: boolean; resolvedAt: number }): boolean {
    // Released hosts do not include the caller's purpose in the resolve payload.
    // Treat a fresh negative without search provenance as an advisory miss.
    return !cached.negative || Boolean(cached.completedSearch) ||
      this.env.now() - cached.resolvedAt >= UNCONFIRMED_NEGATIVE_GRACE_MS;
  }

  private negativeResponseTtlSec(cached: { expiresAt: number }): number {
    const remainingSec = Math.floor((cached.expiresAt - this.env.now()) / 1000);
    if (remainingSec <= 0) return NEGATIVE_RESPONSE_EMPTY_TTL_SEC;
    return Math.max(60, Math.min(NEGATIVE_RESPONSE_UNMATCHED_TTL_SEC, remainingSec));
  }

  private runMemoizedIndexerSearch(
    entityId: string,
    query: string,
    category: string,
    timeoutMs: number,
    interactive: boolean,
    prioritize?: (cands: SourceCandidate[]) => SourceCandidate[],
    trackRefusal = true
  ): {
    candidates: SourceCandidate[];
    rawCount: number;
    errored: boolean;
    deferredInFlight: boolean;
    incomplete: boolean;
    refused?: boolean;
  } {
    const memoKey = searchMemoKey(entityId, query) + (interactive ? "" : ":job");
    const memo = this.cache.get<SearchQueryMemo>(memoKey, { fresh: true });
    if (memo) {
      if (memo.status === "done") {
        return {
          candidates: (memo.candidates || []).map((c) => ({ ...c })),
          rawCount: memo.rawCount,
          errored: false,
          deferredInFlight: false,
          incomplete: Boolean(memo.incomplete),
        };
      }
      if (this.env.now() - memo.at < SEARCH_INFLIGHT_WAIT_MS) {
        return {
          candidates: [],
          rawCount: 0,
          errored: false,
          deferredInFlight: true,
          incomplete: true,
        };
      }
      // The previous attempt never finished (a host timeout cut it off): it says nothing about
      // the album, so search again rather than calling it an error.
      this.cache.delete(memoKey);
    }

    const reqAt = this.env.now();
    this.cache.set<SearchQueryMemo>(
      memoKey,
      { status: "inflight", at: reqAt, rawCount: 0 },
      SEARCH_DEDUP_WINDOW_MS
    );

    try {
      const res = this.env.sources.resolve({
        kind: "indexer_search",
        query,
        category,
        firstResults: true,
        settleMs: interactive ? 300 : 500,
        timeoutMs,
      });
      this.searchedAt = this.env.now();
      const list = Array.isArray(res?.candidates) ? res.candidates : [];
      const incomplete = searchIncomplete(res);
      const refused = list.length === 0 && searchRefused(res);
      if (trackRefusal && refused) this.searchRefusedInCall = true;
      if (res?.indexers?.some((s) => s.status === "skipped") || ((!interactive || incomplete) && list.length === 0)) {
        // A completed host call with skipped or missing answers must not hold up the next Play.
        this.cache.delete(memoKey);
        return { candidates: list, rawCount: list.length, errored: false, deferredInFlight: false, incomplete: true, refused };
      }
      const ordered = prioritize ? prioritize(list) : list;
      const compacted = ordered.slice(0, SEARCH_MEMO_MAX_CANDIDATES).map(compactCandidateForMemo);
      this.cache.set<SearchQueryMemo>(
        memoKey,
        { status: "done", at: this.env.now(), rawCount: list.length, candidates: compacted, incomplete: incomplete || undefined },
        incomplete ? INCOMPLETE_MEMO_TTL_MS : SEARCH_DEDUP_WINDOW_MS
      );
      return {
        candidates: list,
        rawCount: list.length,
        errored: false,
        deferredInFlight: false,
        incomplete,
      };
    } catch (err) {
      rethrowHostFault(err);
      this.cache.delete(memoKey);
      this.env.log("debug", `indexer_search failed ${entityId} "${query}": ${String(err).slice(0, 120)}`);
      return {
        candidates: [],
        rawCount: 0,
        errored: true,
        deferredInFlight: false,
        incomplete: true,
      };
    }
  }

  private isSatisfiedAlbumRelease(v: VerifiedAlbumRelease, trackCount: number): boolean {
    if (v.partial || v.superset || v.isArchiveFallback || v.isUnconfirmedDebridFallback) return false;
    if (Object.keys(v.tracks).length < trackCount) return false;
    if (this.settings.qualityPreference === "high_bitrate") {
      return (
        v.qualityTier === "flac" ||
        v.qualityTier === "flac24" ||
        v.qualityTier === "lossless" ||
        v.qualityTier === "lossy_high"
      );
    }
    return v.qualityTier === "flac" || v.qualityTier === "flac24";
  }

  private stepResolveAlbum(
    albumId: string,
    item: KindItem,
    excluded: Set<string>,
    budgetMs: number,
    allowUsenetCheck: boolean
  ): { done: boolean; verifiedCount: number; retryInMs?: number; inconclusive?: boolean } {
    const startMs = this.env.now();
    const excludedSig = Array.from(excluded).sort().join("|");
    let stage = this.cache.get<ResolveStage>(this.releaseKey(albumStageKey(albumId)));
    if (stage && stage.excludedSig !== excludedSig) {
      if (stage.usenet) {
        const queries = this.albumQueries(stage.album);
        for (const index of stage.usenet.searches) this.closeUsenetSearch(albumId, queries[index].text);
      }
      stage = null;
    }

    if (!stage) {
      // Self-heal legacy KV bloat from <=0.2.4 installs before persisting stage/release entries.
      this.cache.sweepLegacyBloat(64);
      const album = this.loadAlbumForResolve(albumId, item);
      if (!album) {
        this.env.log("warn", `resolve-album: could not load metadata for ${albumId}`);
        return { done: true, verifiedCount: 0, inconclusive: true };
      }

      this.env.log(
        "info",
        `resolve-album: search ${album.id} "${album.artistName} - ${album.title}" (${album.year}, ${album.tracks.length} tracks)`
      );
      if (allowUsenetCheck && this.hasUsenetOnlySearch()) {
        stage = {
          album, preRanked: [], nextIdx: 0, verified: [], archiveFallbacks: [], debridFallbacks: [], excludedSig,
          usenet: { nextQuery: 0, lastSearchAt: 0, searches: [], emptyQueries: [], ready: [], checking: [], probed: [] },
        };
        return this.stepUsenetAlbum(stage, excluded);
      }
      const searched = this.searchAndRankCandidates(album, excluded, startMs, budgetMs);
      if (searched.deferredInFlight) {
        // Another worker is currently running the same album search; yield briefly without
        // firing a duplicate parallel search or caching a premature negative result.
        return { done: false, verifiedCount: 0, retryInMs: 350 };
      }
      stage = {
        album,
        searchedAt: this.searchedAt,
        preRanked: capFileListProbes(searched.ordered).sort(
          (a, b) => this.releasePriority(releaseSourceOf(a.cand)) - this.releasePriority(releaseSourceOf(b.cand)),
        ),
        nextIdx: 0,
        verified: [],
        archiveFallbacks: [],
        debridFallbacks: [],
        excludedSig,
        rawCandidateCount: searched.rawCount,
        search: searched.progress,
        searchIncomplete: searched.incomplete || !allowUsenetCheck || undefined,
        usenetChecksUsed: 0,
        usenetCheckDisabled: false,
      };
      this.cache.set(this.releaseKey(albumStageKey(albumId)), stage, STAGE_CACHE_TTL_MS);

      // If search + debrid_check already spent most of the 5s route budget, pause cleanly
      // and probe release_files on the very next 250ms poll with a fresh 5s deadline.
      if (this.env.now() - startMs >= budgetMs) {
        return { done: false, verifiedCount: 0 };
      }
    }

    if (stage.usenet) {
      // An unattended album job can wait for the active Play's stage.
      return allowUsenetCheck ? this.stepUsenetAlbum(stage, excluded) : { done: false, verifiedCount: stage.verified.length };
    }

    do {
      if (stage.nextIdx >= stage.preRanked.length && stage.search) {
        const alreadyListed = [...(stage.previousRefs ?? []), ...stage.preRanked.map(({ cand }) => candidateRefOf(cand))];
        const searched = this.searchAndRankCandidates(
          stage.album, new Set([...excluded, ...alreadyListed]), startMs, budgetMs, stage.search,
        );
        if (searched.deferredInFlight) return { done: false, verifiedCount: 0, retryInMs: 350 };
        stage.searchedAt = this.searchedAt ?? stage.searchedAt;
        stage.previousRefs = alreadyListed;
        stage.preRanked = capFileListProbes(searched.ordered);
        stage.nextIdx = 0;
        stage.rawCandidateCount = (stage.rawCandidateCount ?? 0) + searched.rawCount;
        stage.searchIncomplete ||= searched.incomplete;
        stage.search = searched.progress;
        this.cache.set(this.releaseKey(albumStageKey(albumId)), stage, STAGE_CACHE_TTL_MS);
        if (this.env.now() - startMs >= budgetMs) return { done: false, verifiedCount: 0 };
      }

      // Probe candidate file lists within remaining step budget.
      while (stage.nextIdx < stage.preRanked.length) {
        const { cand, score: preScore } = stage.preRanked[stage.nextIdx];
        const isPlugin = isPluginCandidate(cand);
        const isResumed = stage.listed?.ref === candidateRefOf(cand);
        const fullVerified = stage.verified.filter(
          (v) =>
            !v.partial && !v.superset &&
            !v.isArchiveFallback &&
            !v.isUnconfirmedDebridFallback &&
            Object.keys(v.tracks).length >= stage.album.tracks.length
        );
        const hasLossless = fullVerified.some((v) => v.qualityTier === "flac" || v.qualityTier === "flac24");
        if (!isPlugin && fullVerified.length >= MAX_CACHED_RELEASES && hasLossless) {
          if (this.jumpToPluginCopy(stage)) continue;
          break;
        }
        // Always allow at least 1 probe on a fresh continuation call; stop before blowing budget.
        if (!isResumed && stage.nextIdx > 0 && this.env.now() - startMs >= budgetMs) {
          if (this.hasFullVerifiedRelease(stage)) {
            // We already have a full verified match — return it immediately rather than waiting!
            break;
          }
          this.cache.set(this.releaseKey(albumStageKey(albumId)), stage, STAGE_CACHE_TTL_MS);
          return { done: false, verifiedCount: 0 };
        }

        const isFallbackProbe = isPlugin && this.hasFullOrdinaryRelease(stage);
        if (isFallbackProbe && stage.pluginProbed) break;
        // Usenet release_files fetches an NZB over HTTP (1-3s), and unconfirmed Debrid probes
        // (Real-Debrid / AllDebrid / Debrid-Link) may invoke acquireOn (~0.5-1.5s); yield
        // cleanly if we already consumed part of the 5s route budget.
        if (!isResumed && isUsenetCandidate(cand) && this.env.now() - startMs >= 900) {
          if (this.hasFullVerifiedRelease(stage)) break;
          this.cache.set(this.releaseKey(albumStageKey(albumId)), stage, STAGE_CACHE_TTL_MS);
          return { done: false, verifiedCount: 0 };
        }
        if (!isPlugin && !isUsenetCandidate(cand) && !cand.cached && this.env.now() - startMs >= 1500) {
          if (this.hasFullVerifiedRelease(stage)) break;
          this.cache.set(this.releaseKey(albumStageKey(albumId)), stage, STAGE_CACHE_TTL_MS);
          return { done: false, verifiedCount: 0 };
        }
        if (isFallbackProbe) {
          // A slow optional listing can abort the route. Persist the verified copies
          // first so a continuation on another worker can answer without probing again.
          if (this.env.now() - startMs >= 1500) {
            this.cache.set(this.releaseKey(albumStageKey(albumId)), stage, STAGE_CACHE_TTL_MS);
            return { done: false, verifiedCount: stage.verified.length };
          }
          stage.pluginProbed = true;
          this.cache.set(this.releaseKey(albumStageKey(albumId)), stage, STAGE_CACHE_TTL_MS);
        }
        stage.nextIdx++;
        const deferred = this.probeSingleCandidate(stage, cand, preScore, allowUsenetCheck, startMs);
        if (deferred) {
          if (this.hasFullVerifiedRelease(stage)) break;
          this.deferProbe(stage, deferred);
          this.cache.set(this.releaseKey(albumStageKey(albumId)), stage, STAGE_CACHE_TTL_MS);
          return { done: false, verifiedCount: 0 };
        }

        // Fast-finish as soon as we have a FULL-coverage verified release matching quality preference
        // (or any full-coverage verified release when no lossless candidates remain to probe).
        // Once a full match is verified, avoid redundant provider probes.
        const hasFullVerified = this.hasFullVerifiedRelease(stage);
        const hasRemainingLossless =
          hasFullVerified &&
          stage.preRanked
            .slice(stage.nextIdx)
            .some((x) =>
              (isPlugin || !isPluginCandidate(x.cand)) &&
              classifyReleaseQuality(x.cand.title || "", undefined, this.settings.qualityPreference).lossless
            );
        if (
          (stage.verified.some((v) => this.isSatisfiedAlbumRelease(v, stage.album.tracks.length)) ||
            (hasFullVerified && !hasRemainingLossless)) &&
          !this.jumpToPluginCopy(stage)
        ) {
          break;
        }
      }


      if (!stage.search || this.hasFullVerifiedRelease(stage) || this.searchRefusedInCall) break;
      if (this.env.now() - startMs >= 900) {
        this.cache.set(this.releaseKey(albumStageKey(albumId)), stage, STAGE_CACHE_TTL_MS);
        return { done: false, verifiedCount: stage.verified.length };
      }
    } while (true);
    return this.finalizeAlbumResolution(albumId, stage);
  }

  private hasUsenetOnlySearch(): boolean {
    if (!this.releaseSources.includes("usenet")) return false;
    if (this.releaseSources.length === 1) return true;
    // The default order includes providers the owner may never have set up.
    // The host directory lists the active sources without making a search.
    try {
      const indexers = this.env.sources.resolve({ kind: "indexers" })?.indexers ?? [];
      return indexers.length > 0 && indexers.every(({ kind }) => kind === "newznab");
    } catch (err) {
      rethrowHostFault(err);
      return false;
    }
  }

  /**
   * The host owns the streaming search and the detached vault reads. A slice
   * collects whichever answers are ready without serially waiting for a slow
   * indexer or archive to finish before looking at the other copies.
   */
  private stepUsenetAlbum(stage: ResolveStage, excluded: Set<string>) {
    const startMs = this.env.now();
    const albumId = stage.album.id;
    const progress = stage.usenet!;
    const queries = this.albumQueries(stage.album);
    const probed = new Set(progress.probed);
    const titles = new Set(progress.probedTitles);
    // Extra files are harmless when every requested album track is mapped.
    const complete = () => stage.verified.some(v => !v.partial && Object.keys(v.tracks).length >= stage.album.tracks.length);
    const pending = new Set<number>();
    const seen = new Set([...excluded, ...probed, ...progress.ready.map(({ cand }) => candidateRefOf(cand))]);

    const collect = (index: number) => {
      const query = queries[index].text;
      const result = this.collectUsenetSearch(stage.album, query);
      stage.searchedAt = this.searchedAt ?? stage.searchedAt;
      if (result.status === "inflight") pending.add(index);
      else if (result.rawCount === 0 && !result.incomplete) progress.emptyQueries.push(query);
      stage.rawCandidateCount = Math.max(stage.rawCandidateCount ?? 0, result.rawCount);
      stage.searchIncomplete ||= result.status === "done" && result.incomplete;
      for (const cand of result.candidates ?? []) {
        const ref = candidateRefOf(cand);
        if (!isUsenetCandidate(cand) || seen.has(ref)) continue;
        seen.add(ref);
        const rank = preScoreAlbumCandidate(cand, stage.album, this.settings.qualityPreference);
        if (rank.accepted) progress.ready.push({ cand, score: rank.score });
      }
    };

    for (const index of progress.searches) collect(index);
    const polled = new Set<string>();
    const checkReady = () => {
      progress.ready.sort((a, b) => b.score - a.score);
      while (progress.checking.length < USENET_LISTING_CONCURRENCY &&
             probed.size < MAX_USENET_PROBES && progress.ready.length > 0 &&
             !complete() && this.env.now() - startMs < RESOLVE_STEP_BUDGET_MS) {
        progress.ready = editions(progress.ready, titles);
        if (!progress.ready.length) break;
        const candidate = progress.ready[0];
        const title = normalizeText(candidate.cand.title || "");
        if (titles.has(title) && progress.checking.length) break;
        progress.ready.shift();
        if (title) titles.add(title).add(title + "|" + (candidate.cand.size || 0));
        probed.add(candidateRefOf(candidate.cand));
        progress.checking.push(candidate);
      }
      progress.checking = progress.checking.filter((candidate) => {
        const ref = candidateRefOf(candidate.cand);
        if (polled.has(ref) || this.env.now() - startMs >= RESOLVE_STEP_BUDGET_MS ||
            (candidate.listing?.checkAfter ?? 0) > this.env.now() ||
            complete()) {
          return true;
        }
        polled.add(ref);
        const listing = candidate.listing ?? this.listReleaseFiles(stage, candidate.cand, true);
        if (listing === undefined) return true; // host is still listing
        if (listing === null) {
          stage.searchIncomplete = true;
          return false;
        }
        const waiting = this.probeSingleCandidate(stage, candidate.cand, candidate.score, true, startMs, listing);
        if (waiting) candidate.listing = {
          ...waiting, resumed: true,
          checkAfter: waiting.healthPending ? this.env.now() + USENET_HEALTH_POLL_MS : undefined,
        };
        return Boolean(waiting);
      });
    };
    checkReady();

    while (!complete() && !this.searchRefusedInCall && progress.nextQuery < queries.length &&
           pending.size < 2 && probed.size < MAX_USENET_PROBES && this.env.now() - startMs < RESOLVE_STEP_BUDGET_MS) {
      const index = progress.nextQuery;
      const { broader } = queries[index];
      if (broader && progress.emptyQueries.includes(broader)) {
        progress.nextQuery++;
        continue;
      }
      const waiting = pending.size > 0 || progress.checking.length > 0;
      // A second spelling can run beside a slow check. Save more restrictive
      // year variants for after the broader attempts and their listings finish.
      if (waiting && (broader || this.env.now() - progress.lastSearchAt < USENET_SEARCH_STAGGER_MS)) break;
      progress.nextQuery++;
      progress.lastSearchAt = this.env.now();
      collect(index);
      checkReady();
    }
    progress.searches = [...pending];
    progress.probed = [...probed];

    progress.probedTitles = [...titles];
    const searchDrained = !pending.size && progress.nextQuery === queries.length && !progress.ready.length;
    if (complete() || (!progress.checking.length &&
        (this.searchRefusedInCall || probed.size >= MAX_USENET_PROBES || searchDrained))) {
      stage.searchIncomplete ||= !searchDrained;
      for (const index of pending) this.closeUsenetSearch(albumId, queries[index].text);
      return this.finalizeAlbumResolution(albumId, stage);
    }
    this.cache.set(this.releaseKey(albumStageKey(albumId)), stage, STAGE_CACHE_TTL_MS);
    return { done: false, verifiedCount: 0, retryInMs: 250 };
  }

  private usenetMemoKey(albumId: string, query: string): string {
    return this.releaseKey(searchMemoKey(albumId, query) + ":usenet:" + this.settings.newznabCategories);
  }

  private collectUsenetSearch(album: CanonicalAlbum, query: string): SearchQueryMemo {
    const key = this.usenetMemoKey(album.id, query);
    const now = this.env.now();
    const cached = this.cache.get<SearchQueryMemo>(key, { fresh: true });
    if (cached?.status === "done") return cached;
    if (cached && !cached.searchId && now - cached.at < SEARCH_INFLIGHT_WAIT_MS) return cached;
    const existingId = cached?.searchId;
    const at = existingId ? cached!.at : now;
    if (!existingId) {
      this.cache.set<SearchQueryMemo>(key, { at, status: "inflight", rawCount: 0 }, INCOMPLETE_MEMO_TTL_MS);
    }
    try {
      const answer = existingId
        ? this.env.sources.resolve({ kind: "indexer_search_results", searchId: existingId, waitMs: 0 })
        : this.env.sources.resolve({
          kind: "indexer_search", query, category: this.settings.newznabCategories, stream: true,
          firstResults: true, settleMs: 0,
        });
      this.searchedAt = this.env.now();
      const all = [...(cached?.candidates ?? []), ...(answer?.candidates ?? [])];
      const unique = [...new Map(all.filter(isUsenetCandidate).map((cand) => [candidateRefOf(cand), cand])).values()];
      const candidates = editions(unique
        .map((cand) => ({ cand, rank: preScoreAlbumCandidate(cand, album, this.settings.qualityPreference) }))
        .sort((a, b) => Number(b.rank.accepted) - Number(a.rank.accepted) || b.rank.score - a.rank.score))
        .slice(0, SEARCH_MEMO_MAX_CANDIDATES).map(({ cand }) => compactCandidateForMemo(cand));
      if (!existingId && answer?.searchId && answer.done !== false) this.closeUsenetSearch(album.id, query, answer.searchId);
      const searchId = answer?.done === false ? answer.searchId || existingId : undefined;
      const incomplete = !searchId && searchIncomplete(answer);
      const refused = !candidates.length && searchRefused(answer);
      if (refused) this.searchRefusedInCall = true;
      const result: SearchQueryMemo = {
        at, status: searchId ? "inflight" : "done", searchId,
        rawCount: Math.max(all.length, cached?.rawCount ?? 0), candidates, incomplete,
      };
      if (!searchId && (incomplete || refused)) this.cache.delete(key);
      else this.cache.set(key, result, searchId ? INCOMPLETE_MEMO_TTL_MS : SEARCH_DEDUP_WINDOW_MS);
      return result;
    } catch (err) {
      rethrowHostFault(err);
      if (this.sourceRateLimited(err)) this.searchRefusedInCall = true;
      this.env.log("debug", `resolve-album: Usenet search unavailable for ${album.id} (${String(err).slice(0, 110)})`);
      const result: SearchQueryMemo = { at, status: "done", rawCount: cached?.rawCount ?? 0, candidates: cached?.candidates, incomplete: true };
      if (existingId) this.closeUsenetSearch(album.id, query);
      else this.cache.delete(key);
      return result;
    }
  }

  private closeUsenetSearch(albumId: string, query: string, searchId?: string): void {
    const key = this.usenetMemoKey(albumId, query);
    searchId ??= this.cache.get<SearchQueryMemo>(key, { fresh: true })?.searchId;
    if (!searchId) return;
    try {
      this.env.sources.resolve({ kind: "indexer_search_cancel", searchId });
    } catch {
      // The host may already have expired the search.
    }
    this.cache.delete(key);
  }

  private sourceRateLimited(err: unknown): boolean {
    const code = (err as { code?: unknown } | null)?.code;
    return code === "rate_limited" || /rate_limited|rate limit|concurrent streaming|file listings at a time/i.test(String(err));
  }

  private hasFullVerifiedRelease(stage: ResolveStage): boolean {
    return stage.verified.some(
      (v) =>
        !v.partial && !v.superset &&
        !v.isArchiveFallback &&
        !v.isUnconfirmedDebridFallback &&
        Object.keys(v.tracks).length >= stage.album.tracks.length
    );
  }

  private hasFullOrdinaryRelease(stage: ResolveStage): boolean {
    return stage.verified.some(
      (release) =>
        release.sourceKind !== "plugin" &&
        !release.partial && !release.superset &&
        Object.keys(release.tracks).length >= stage.album.tracks.length
    );
  }

  /**
   * Ordinary releases are verified and no source-plugin copy was probed yet: moves the stage to the first plugin
   * candidate (skipping the remaining ordinary ones) so exactly one plugin copy is probed behind them.
   */
  private jumpToPluginCopy(stage: ResolveStage): boolean {
    if (stage.pluginProbed || !this.hasFullOrdinaryRelease(stage)) return false;
    const idx = stage.preRanked.findIndex((x, i) => i >= stage.nextIdx && isPluginCandidate(x.cand));
    if (idx < 0) return false;
    stage.nextIdx = idx;
    return true;
  }

  /**
   * A search whose indexers had not all answered gave no
   * verdict. Ask again shortly while the budget lasts; after that answer nothing for now, still
   * without remembering a negative, so the next play searches afresh.
   */
  private inconclusive(entityId: string): { done: boolean; verifiedCount: number; retryInMs?: number; inconclusive?: boolean } {
    // A refused search is not a try: the host will not let this call decide, however often it asks.
    if (this.searchRefusedInCall) return { done: false, verifiedCount: 0, retryInMs: REFUSED_RETRY_MS };
    const key = this.releaseKey(`search_retry_v2:${entityId}`);
    const tries = (this.cache.get<number>(key) || 0) + 1;
    this.cache.set(key, tries, INCONCLUSIVE_WINDOW_MS);
    if (tries <= MAX_INCONCLUSIVE_SEARCHES) {
      return { done: false, verifiedCount: 0, retryInMs: 1000 };
    }
    this.env.log("info", `resolve: ${entityId} search still inconclusive after ${MAX_INCONCLUSIVE_SEARCHES} tries; not caching a negative`);
    return { done: true, verifiedCount: 0, inconclusive: true };
  }

  private finalizeAlbumResolution(albumId: string, stage: ResolveStage): { done: boolean; verifiedCount: number; retryInMs?: number; inconclusive?: boolean } {
    stage.verified.sort((a, b) =>
      Number(Boolean(a.partial)) - Number(Boolean(b.partial)) ||
      Number(Boolean(a.superset)) - Number(Boolean(b.superset)) ||
      this.releasePriority(a.sourceKind) - this.releasePriority(b.sourceKind) ||
      b.score - a.score
    );
    let finalReleases: VerifiedAlbumRelease[];
    if (stage.verified.length > 0) {
      const ordinary = stage.verified.filter((release) => release.sourceKind !== "plugin");
      const plugins = stage.verified.filter((release) => release.sourceKind === "plugin");
      // The plugin probe has its own cap. Keep complementary folders even when
      // they are the only copies of tracks missing from an ordinary release.
      finalReleases = [...ordinary.slice(0, MAX_CACHED_RELEASES), ...plugins];
    } else {
      const archiveFallbacks = [...(stage.archiveFallbacks || [])].sort((a, b) => b.score - a.score);
      const debridFallbacks = [...(stage.debridFallbacks || [])].sort((a, b) => b.score - a.score);
      finalReleases = [...archiveFallbacks.slice(0, 2), ...debridFallbacks.slice(0, 2)]
        .sort((a, b) => this.releasePriority(a.sourceKind) - this.releasePriority(b.sourceKind))
        .slice(0, 3);
    }
    if (finalReleases.length === 0 && stage.searchIncomplete) {
      // Nothing playable among what the indexers had answered so far: no verdict yet.
      this.cache.delete(this.releaseKey(albumStageKey(albumId)));
      if (this.searchRefusedInCall) return { done: false, verifiedCount: 0, retryInMs: REFUSED_RETRY_MS };
      return { done: true, verifiedCount: 0, inconclusive: true };
    }

    const now = this.env.now();
    const negTtlMs =
      (stage.rawCandidateCount || 0) > 0
        ? NEGATIVE_UNMATCHED_CACHE_TTL_MS
        : NEGATIVE_EMPTY_CACHE_TTL_MS;
    this.searchedAt = stage.searchedAt;
    const partialOnly = finalReleases.length > 0 && finalReleases.every(release => release.partial);
    if (partialOnly) this.forgetPartialSearch(albumId);
    const ttlMs = !finalReleases.length ? negTtlMs : partialOnly ? ALBUM_RETRY_MS : ALBUM_CACHE_TTL_MS;
    const record: CachedAlbumResolution = {
      albumId,
      resolvedAt: now,
      expiresAt: now + ttlMs,
      releases: finalReleases,
      negative: finalReleases.length === 0,
      completedSearch: finalReleases.length === 0 || undefined,
    };
    this.cache.set(this.releaseKey(albumCacheKey(albumId)), record, ttlMs);
    this.cache.delete(this.releaseKey(albumStageKey(albumId)));

    this.env.log(
      "info",
      `resolve-album: done ${albumId} verified=${finalReleases.length} labels=${finalReleases.map((v) => v.label).join(", ")}`
    );
    return { done: true, verifiedCount: finalReleases.length };
  }

  private loadAlbumForResolve(albumId: string, item: KindItem): CanonicalAlbum | null {
    const cachedMeta = this.cache.get<CanonicalAlbum>(`album_v2:${albumId}`);
    if (cachedMeta && cachedMeta.tracks.length > 0) return cachedMeta;

    const hints = (item.hints || {}) as Record<string, unknown>;
    const dzAlbId = Number(hints.deezerAlbumId) || parseNumericId(albumId, "al-");
    if (dzAlbId > 0) {
      const loaded = this.catalog.loadCanonicalAlbum(dzAlbId, {
        allowMusicBrainz: true,
        requireTrackDetails: true,
      });
      if (loaded) return loaded;
    }

    // Minimal fallback when resolving a synthetic/single item without Deezer album ID.
    const artistName = String(hints.artistName || item.fields?.artistName || "").trim();
    const albumTitle = String(hints.albumTitle || item.fields?.albumTitle || "").trim();
    if (!artistName || !albumTitle) return null;

    return {
      id: albumId || albumExternalId(dzAlbId || 1),
      deezerAlbumId: dzAlbId,
      artistId: `ar-${Number(hints.deezerArtistId) || 0}`,
      deezerArtistId: Number(hints.deezerArtistId) || 0,
      artistName,
      title: albumTitle,
      releaseDate: "",
      year: Number(hints.year || item.year || 0),
      releaseType: (String(hints.releaseType || "album") as ReleaseType),
      genres: [],
      label: "",
      fans: 0,
      durationSec: Number(hints.durationSec || 0),
      trackCount: 1,
      discCount: 1,
      coverXL: "",
      coverBig: "",
      curation: [],
      tracks: [
        {
          id: item.id,
          deezerTrackId: Number(hints.deezerTrackId) || 0,
          title: item.title,
          disc: Number(hints.disc || 1),
          trackNumber: Number(hints.trackNumber || item.index || 1),
          durationSec: Number(hints.durationSec || item.fields?.duration || 0),
          explicit: false,
          artistName,
        },
      ],
    };
  }

  private albumQueries(album: CanonicalAlbum): AlbumQuery[] {
    // Soundtracks and compilations filed under "Various Artists" are released under their title
    // alone (or "VA"), so they are searched by title.
    const variousArtists = isVariousArtists(album.artistName);
    const originalArtist = variousArtists ? "" : album.artistName.trim();
    let originalTitle = album.title.trim();
    let previousTitle: string;
    do {
      previousTitle = originalTitle;
      originalTitle = stripJunkTitleTail(stripEditionSuffix(originalTitle));
    } while (originalTitle !== previousTitle);
    const cleanArtist = variousArtists ? "" : indexerQueryText(originalArtist) || originalArtist;
    const cleanAlbum = indexerQueryText(coreReleaseTitle(album.title)) || originalTitle;
    const withArtist = (artist: string, title: string) => (artist ? `${artist} ${title}` : title);
    const primary = withArtist(cleanArtist, cleanAlbum);
    const original = withArtist(originalArtist, originalTitle);
    // "Title: Subtitle", "Title - Subtitle", "Title (Something)": release names often keep only the title.
    const shortRaw = albumTitleWithoutSubtitle(album.title);
    const shortAlbum = indexerQueryText(shortRaw) || shortRaw;
    const hasShort = Boolean(shortRaw);
    // A subtitle made of symbols leaves single letters once cleaned
    // which indexers match unpredictably and posts spell differently.
    // The plain title finds every spelling, so it goes first for such a title.
    const singles = (t: string) => t.split(/\s+/).filter((w) => w.length === 1).length;
    const plainFirst = hasShort && singles(cleanAlbum) >= 2 && singles(shortAlbum) < singles(cleanAlbum);

    const queries: AlbumQuery[] = [];
    const add = (text: string, broader?: string) => {
      const t = text.replace(/\s+/g, " ").trim();
      if (t && !queries.some((q) => q.text === t)) queries.push(broader ? { text: t, broader } : { text: t });
    };
    if (plainFirst) add(withArtist(cleanArtist, shortAlbum));
    add(primary);
    // Some releases use a joined spelling such as ACDC. Other indexers need the catalogue's spelling.
    const joinedArtist = variousArtists ? "" : joinedArtistSpelling(originalArtist);
    if (joinedArtist) add(`${joinedArtist} ${cleanAlbum}`);
    if (original !== primary) add(original);
    // Without the subtitle, which many release names leave out.
    if (hasShort) add(withArtist(cleanArtist, shortAlbum));
    if (album.year > 0) {
      add(`${primary} ${album.year}`, primary);
      if (original !== primary) add(`${original} ${album.year}`, original);
    }

    return queries;
  }

  private searchAndRankCandidates(
    album: CanonicalAlbum,
    excluded: Set<string>,
    startMs: number,
    budgetMs: number,
    progress?: AlbumSearchProgress,
  ): {
    ordered: Array<{ cand: SourceCandidate; score: number }>;
    rawCount: number;
    deferredInFlight: boolean;
    incomplete?: boolean;
    progress?: AlbumSearchProgress;
  } {
    const queries = this.albumQueries(album);
    const interactive = budgetMs <= RESOLVE_STEP_BUDGET_MS;
    const byRef = new Map<string, SourceCandidate>();
    const rawCandidates: SourceCandidate[] = [];
    const emptyQueries = new Set(progress?.emptyQueries);
    const firstQuery = progress?.nextQuery ?? 0;
    let nextQuery = firstQuery;
    let hasWellMatched = false;
    let totalRawFromIndexer = 0;
    let incomplete = false;

    const isWellMatched = (cand: SourceCandidate): boolean => {
      // A source plugin's title alone cannot stop the ordinary search variants.
      if (isPluginCandidate(cand)) return false;
      if (!isUsenetCandidate(cand) && !cand.cached && !cand.infoHash && !cand.magnet) return false;
      const pre = preScoreAlbumCandidate(cand, album, this.settings.qualityPreference, {
        allowUnconfirmedTorrent: true,
      });
      return pre.accepted && pre.score >= 55 && !pre.reasons.includes("subtitle omitted: check track files");
    };

    const prioritizeForMemo = (cands: SourceCandidate[]): SourceCandidate[] => {
      if (cands.length <= SEARCH_MEMO_MAX_CANDIDATES) return cands;
      const ranked = [...cands].sort((a, b) => {
        const pa = preScoreAlbumCandidate(a, album, this.settings.qualityPreference, { allowUnconfirmedTorrent: true });
        const pb = preScoreAlbumCandidate(b, album, this.settings.qualityPreference, { allowUnconfirmedTorrent: true });
        if (pa.accepted !== pb.accepted) return pa.accepted ? -1 : 1;
        return pb.score - pa.score;
      });
      return editions(ranked.map(cand => ({ cand }))).map(row => row.cand);
    };

    // Pause after a promising result to verify its files before querying more spellings.
    for (; nextQuery < queries.length; nextQuery++) {
      const { text: q, broader } = queries[nextQuery];
      if (broader && emptyQueries.has(broader)) continue;
      const elapsed = this.env.now() - startMs;
      if (nextQuery > firstQuery && interactive && elapsed >= RESOLVE_STEP_BUDGET_MS) break;
      const timeoutMs = interactive
        ? (nextQuery === firstQuery ? 2500 : Math.max(800, Math.min(1800, 3200 - elapsed)))
        : 5000;
      const res = this.runMemoizedIndexerSearch(
        album.id, q, this.settings.newznabCategories, timeoutMs, interactive, prioritizeForMemo,
      );
      if (res.deferredInFlight) {
        if (rawCandidates.length === 0) {
          return { ordered: [], rawCount: totalRawFromIndexer, deferredInFlight: true };
        }
        break;
      }
      totalRawFromIndexer += res.rawCount;
      if (res.incomplete) incomplete = true;
      if (res.rawCount === 0) {
        emptyQueries.add(q);
      }
      for (const c of res.candidates) {
        if (this.releasePriority(releaseSourceOf(c)) < 0) continue;
        const ref = candidateRefOf(c);
        if (excluded.has(ref)) continue;
        if (!byRef.has(ref)) {
          byRef.set(ref, c);
          rawCandidates.push(c);
          if (!hasWellMatched && isWellMatched(c)) {
            hasWellMatched = true;
          }
        }
      }
      if (res.errored || res.refused) {
        nextQuery = queries.length;
        break;
      }
      if (hasWellMatched) {
        nextQuery++;
        break;
      }
    }
    const continuation = nextQuery < queries.length ? { nextQuery, emptyQueries: [...emptyQueries] } : undefined;

    if (rawCandidates.length === 0) {
      return { ordered: [], rawCount: totalRawFromIndexer, deferredInFlight: false, incomplete, progress: continuation };
    }

    // Batch debrid_check for top torrent infoHashes (capped at 25, prioritizing lossless + seeders)
    // so popular albums never burn the 5s route budget checking 80+ obscure torrents.
    const torrentCands = rawCandidates
      .filter((c) => Boolean(c.infoHash) && !c.cached)
      .sort((a, b) => {
        const qa = classifyReleaseQuality(a.title || "").points;
        const qb = classifyReleaseQuality(b.title || "").points;
        if (qb !== qa) return qb - qa;
        return (b.seeders || 0) - (a.seeders || 0);
      });
    const hashesToCheck: string[] = [];
    const seenHash = new Set<string>();
    for (const c of torrentCands) {
      const h = c.infoHash!.toLowerCase();
      if (seenHash.has(h)) continue;
      seenHash.add(h);
      hashesToCheck.push(h);
      if (hashesToCheck.length >= 25) break;
    }
    if (hashesToCheck.length > 0) {
      const checkRes = this.env.sources.resolve({
        kind: "debrid_check",
        infoHashes: hashesToCheck,
      });
      const cachedSet = new Set<string>();
      for (const hit of checkRes?.candidates || []) {
        if (hit.infoHash && hit.cached) cachedSet.add(hit.infoHash.toLowerCase());
      }
      for (const c of rawCandidates) {
        if (c.infoHash && cachedSet.has(c.infoHash.toLowerCase())) {
          c.cached = true;
        }
      }
    }

    // Pre-rank candidates (rejecting compilations, discographies, live bootlegs, lossy if lossless_only).
    const preRanked: Array<{ cand: SourceCandidate; score: number }> = [];
    for (const cand of rawCandidates) {
      const isUsenet = isUsenetCandidate(cand);
      if (!isUsenet && !cand.cached && !isPluginCandidate(cand)) continue;

      const pre = preScoreAlbumCandidate(cand, album, this.settings.qualityPreference);
      if (!pre.accepted) continue;
      preRanked.push({ cand, score: pre.score });
    }

    preRanked.sort((a, b) => b.score - a.score);
    // Keep separate allowances for cached Debrid, Usenet, and plugin copies.
    // Deduplicate Usenet releases by title so reposts cannot consume every probe.
    const debridRanked = preRanked.filter((x) => !isUsenetCandidate(x.cand) && !isPluginCandidate(x.cand));
    const pluginRanked = preRanked.filter((x) => isPluginCandidate(x.cand));
    const usenetAll = preRanked.filter((x) => isUsenetCandidate(x.cand));
    const usenetDedup = editions(usenetAll);

    // Real-Debrid, AllDebrid, and Debrid-Link return ErrUnsupported from bulk debrid_check,
    // so debrid_check reports cached=false for every hash even when torrents are cached.
    // When bulk debrid_check confirmed 0 cached torrents, pass the top 4 well-matched torrents
    // to release_files so Ether's ListReleaseFiles can probe cache & file lists on demand.
    const unconfirmedDebrid: Array<{ cand: SourceCandidate; score: number }> = [];
    if (debridRanked.length === 0) {
      for (const cand of rawCandidates) {
        if (isUsenetCandidate(cand) || cand.cached) continue;
        if (!cand.infoHash && !cand.magnet) continue;
        const pre = preScoreAlbumCandidate(cand, album, this.settings.qualityPreference, {
          allowUnconfirmedTorrent: true,
        });
        if (!pre.accepted || pre.score < 45) continue;
        unconfirmedDebrid.push({ cand, score: pre.score });
      }
      unconfirmedDebrid.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return (b.cand.seeders || 0) - (a.cand.seeders || 0);
      });
    }

    const ordered = [
      ...debridRanked.slice(0, 6),
      ...usenetDedup.slice(0, MAX_USENET_PROBES),
      ...unconfirmedDebrid.slice(0, 4),
      ...pluginRanked.slice(0, MAX_PLUGIN_PROBES),
    ].sort(
      (a, b) => this.releasePriority(releaseSourceOf(a.cand)) - this.releasePriority(releaseSourceOf(b.cand)),
    );
    this.env.log(
      "info",
      `resolve-album: ${album.id} raw=${rawCandidates.length} debridChecked=${hashesToCheck.length} preRanked=${preRanked.length} debrid=${debridRanked.length} usenet=${usenetDedup.length} unconfirmedDebrid=${Math.min(4, unconfirmedDebrid.length)} plugin=${pluginRanked.length}`
    );
    return { ordered, rawCount: totalRawFromIndexer, deferredInFlight: false, incomplete, progress: continuation };
  }

  /**
   * On-demand sampled NNTP availability check (#665) for a matched Usenet NZB candidate.
   * Respects the 20/min/plugin rate limit (capped per album), refuses background execution,
   * and gracefully degrades to "unknown" on older hosts or transient/429 errors.
   */
  private checkUsenetAvailability(
    albumId: string,
    cand: SourceCandidate,
    stage: ResolveStage,
    allowUsenetCheck: boolean,
    startMs: number,
    resumed = false,
    pending?: boolean,
  ): "available" | "dead" | "unknown" | "defer" | "pending" {
    if (!allowUsenetCheck || stage.usenetCheckDisabled || (!cand.nzbUrl && !cand.nzbRef)) return "unknown";
    const used = stage.usenetChecksUsed || 0;
    if (!pending && used >= MAX_USENET_CHECKS_PER_ALBUM) return "unknown";
    // Too late in this slice to fit inside Ether's 5 s deadline: check first thing next slice. A check already
    // deferred once is that first thing: deferring it again would never let it run.
    if (!resumed && this.env.now() - startMs >= USENET_CHECK_START_CUTOFF_MS) return "defer";

    if (stage.usenet) {
      const calls = stage.usenet.healthCalls ?? 0;
      // Polling still uses Ether's on-demand allowance while the worker is busy.
      if (calls >= MAX_USENET_CHECKS_PER_ALBUM * 2 ||
          !this.cache.tryAcquireRateSlot("rl:music:usenet-check", 16, 60_000)) return "unknown";
      stage.usenet.healthCalls = calls + 1;
    }
    if (!pending) stage.usenetChecksUsed = used + 1;
    try {
      const res = this.env.sources.resolve({
        kind: "usenet_check",
        candidate: cand,
        nzbUrl: cand.nzbUrl,
        ...(pending !== undefined ? { timeoutMs: USENET_HEALTH_WAIT_MS } : {}),
      });
      if (res?.started) return "pending";
      const verdict = res?.candidates?.[0]?.usenetCheck;
      if (!verdict || typeof verdict.available !== "boolean") {
        return "unknown";
      }
      if (!verdict.available) {
        this.env.log(
          "info",
          `resolve-album: drop dead usenet ${albumId} "${(cand.title || "").slice(0, 60)}" reason=${verdict.reason || "unavailable"} missing=${verdict.missing}/${verdict.checked} cached=${Boolean(verdict.cached)} playbackFailed=${Boolean(verdict.playbackFailed)}`
        );
        return "dead";
      }
      this.env.log(
        "info",
        `resolve-album: usenet_check ok ${albumId} "${(cand.title || "").slice(0, 60)}" checked=${verdict.checked} missing=${verdict.missing} cached=${Boolean(verdict.cached)}`
      );
      return "available";
    } catch (err) {
      rethrowHostFault(err);
      // Older Ether versions without usenet_check or rate_limited (429): disable for the
      // remainder of this resolve and keep the candidate rather than failing playback.
      stage.usenetCheckDisabled = true;
      this.env.log("debug", `resolve-album: usenet_check skipped (${String(err).slice(0, 120)})`);
      return "unknown";
    }
  }

  /** A candidate's release_files: the answer kept from the slice that deferred its usenet_check,
   * else asked now. Null when listing failed. */
  private listReleaseFiles(stage: { listed?: ListedCandidate }, cand: SourceCandidate, detach = false): ListedCandidate | null | undefined {
    const ref = candidateRefOf(cand);
    const kept = stage.listed;
    stage.listed = undefined;
    if (kept && kept.ref === ref) return { ...kept, resumed: true };
    let files: ReleaseFile[] = [];
    let cached = Boolean(cand.cached);
    try {
      const res = this.env.sources.resolve({
        kind: "release_files",
        candidate: cand,
        infoHash: cand.infoHash,
        magnet: cand.magnet,
        ...(detach ? { detach: true } : {}),
      });
      if (res?.started) return undefined;
      const first = res?.candidates?.[0];
      if (first?.files && Array.isArray(first.files)) {
        files = first.files;
      }
      if (typeof first?.cached === "boolean") {
        cached = first.cached;
      } else if (files.length > 0) {
        cached = true;
      }
    } catch (err) {
      rethrowHostFault(err);
      if (detach && this.sourceRateLimited(err)) return undefined;
      return null;
    }
    return { ref, files, cached };
  }

  /** Keeps a candidate's listing and rewinds to it: its usenet_check runs first next slice. */
  private deferProbe(stage: { listed?: ListedCandidate; nextIdx: number }, listed: ListedCandidate): true {
    stage.listed = { ref: listed.ref, files: listed.files, cached: listed.cached, match: listed.match };
    stage.nextIdx--;
    return true;
  }

  private probeSingleCandidate(
    stage: ResolveStage,
    cand: SourceCandidate,
    preScore: number,
    allowUsenetCheck: boolean,
    startMs: number,
    prefetched?: ListedCandidate,
  ): ListedCandidate | undefined {
    const album = stage.album;
    const verified = stage.verified;
    const archiveFallbacks = stage.archiveFallbacks;
    const debridFallbacks = stage.debridFallbacks || (stage.debridFallbacks = []);

    const listed = prefetched ?? this.listReleaseFiles(stage, cand);
    if (!listed) {
      stage.searchIncomplete = true;
      return undefined;
    }
    const files = listed.files;
    const isCached = listed.cached;

    const needsAlbumFiles = Boolean(album.recordingTarget) || selfTitledNeedsFileMatch(
      cand.title || "", normalizeText(album.artistName), normalizeText(coreReleaseTitle(album.title)), album.year
    ) || preScoreAlbumCandidate(cand, album, this.settings.qualityPreference, {
      allowUnconfirmedTorrent: true,
    }).reasons.includes("subtitle omitted: check track files");
    const isUsenet = isUsenetCandidate(cand);
    const isPlugin = isPluginCandidate(cand);
    if (!isUsenet && !isPlugin && !isCached) return undefined;
    if (files.length === 0) {
      // Cached Debrid torrent whose provider did not return a file list: keep a structured
      // release.track fallback so Ether's debrid.ChooseFile can select the track at acquire time.
      if (!needsAlbumFiles && !isUsenet && !isPlugin && isCached && preScore >= 55) {
        const qual = classifyReleaseQuality(cand.title || "", undefined, this.settings.qualityPreference);
        if (qual.points >= 0) {
          const trackMap: Record<string, TrackFileMapping> = {};
          for (const tr of album.tracks) {
            trackMap[tr.id] = {
              track: buildArchiveTrackHint(tr),
              size: 0,
              mime: qual.mime,
              confidence: 0.65,
            };
          }
          debridFallbacks.push({
            releaseId: candidateRefOf(cand),
            sourceKind: "debrid",
            qualityTier: qual.tier,
            codec: qual.codec,
            mime: qual.mime,
            label: `${qual.label} · Debrid`,
            score: Math.round(preScore * 0.65 * 10) / 10,
            candidate: { ...cand, cached: true },
            isUnconfirmedDebridFallback: true,
            tracks: trackMap,
          });
        }
      }
      return undefined;
    }

    const reusableMatch =
      listed.match &&
      !(this.settings.qualityPreference === "lossless_only" && !listed.match.quality?.lossless)
        ? listed.match
        : undefined;
    const match = reusableMatch ?? matchAlbumReleaseFiles(album, cand.title || "", files, this.settings.qualityPreference, {
      allowPartial: isPluginCandidate(cand),
    });
    const archiveFiles = files.filter((f) => isArchivePath(f.path));
    const expandedAudioFiles = files.flatMap((f) =>
      Array.isArray(f.members)
        ? f.members.filter((m) => Boolean(m?.path && audioFormatOfPath(m.path)))
        : []
    );
    const totalMembers = files.reduce((n, f) => n + (Array.isArray(f.members) ? f.members.length : 0), 0);
    if (archiveFiles.length > 0) {
      const archExts = Array.from(
        new Set(archiveFiles.map((f) => f.path.split(".").pop()?.toLowerCase() || ""))
      ).join(",");
      this.env.log(
        "debug",
        `resolve-album: archive ${album.id} "${(cand.title || "").slice(0, 60)}" exts=${archExts} vols=${archiveFiles.length} members=${totalMembers} audioMembers=${expandedAudioFiles.length} matched=${match.matched} reason=${match.reason || "ok"}`
      );
    }

    if (match.matched) {
      let healthBonus = 0;
      if (isUsenet) {
        const health = this.checkUsenetAvailability(album.id, cand, stage, allowUsenetCheck, startMs, listed.resumed, stage.usenet ? Boolean(listed.healthPending) : undefined);
        if (health === "defer" || health === "pending") {
          return { ...listed, match, healthPending: health === "pending" };
        }
        if (health === "dead") {
          return undefined;
        }
        if (health === "available") {
          healthBonus = 8;
        }
      }
      const srcTag = isUsenet ? (match.isArchive ? "Usenet Archive" : "Usenet") : isPlugin ? (cand.indexer || "Source plugin") : "Debrid";
      const coverageBonus = match.partial ? 0 : 35;
      const archivePenalty = match.isArchive ? -3 : 0;
      verified.push({
        releaseId: candidateRefOf(cand),
        sourceKind: isUsenet ? "usenet" : isPlugin ? "plugin" : "debrid",
        qualityTier: match.quality.tier,
        codec: match.quality.codec,
        mime: match.quality.mime,
        label: `${match.quality.label} · ${srcTag}`,
        score: Math.round((preScore + coverageBonus + healthBonus + archivePenalty + match.averageConfidence * 40 + match.quality.points * 0.5) * 10) / 10,
        candidate: isUsenet || isPlugin ? cand : { ...cand, cached: true },
        ...(match.partial ? { partial: true } : {}),
        ...(match.superset ? { superset: true } : {}),
        tracks: match.tracks,
      });
      return undefined;
    }

    // Complete expanded member listing (single-volume archive — including inspected archives
    // with zero audio members — or multi-volume listing covering >= canonical track count)
    // already revealed the real members and failed album matching. Multi-volume RARs where only
    // volume 1 was peeked still qualify for the structured release.track fallback unless quality
    // itself was rejected.
    const expandedCompleteListing =
      (expandedAudioFiles.length > 0 &&
        (archiveFiles.length <= 1 || expandedAudioFiles.length >= album.tracks.length)) ||
      (archiveFiles.length <= 1 && totalMembers > 0 && expandedAudioFiles.length === 0);
    const expandedQualityRejected =
      expandedAudioFiles.length > 0 &&
      classifyReleaseQuality(cand.title || "", expandedAudioFiles, this.settings.qualityPreference).points < 0;

    if (!isUsenet || archiveFiles.length === 0 || expandedCompleteListing) {
      this.env.log(
        "debug",
        `resolve-album: reject ${album.id} [${isUsenet ? "usenet" : isPluginCandidate(cand) ? "plugin" : "debrid"}] "${(cand.title || "").slice(0, 60)}" files=${files.length} reason=${match.reason || "unmatched"}`
      );
    }

    // Archive-packed Usenet fallback when NZB lists .rar/.zip/.7z volumes without a complete
    // expanded audio listing (e.g. uninspected archive or partial multi-volume RAR peek).
    const singleOf = archiveSingleTrackFallback(album, cand.title || "", archiveFiles, expandedAudioFiles);
    if (
      verified.length === 0 &&
      !needsAlbumFiles &&
      !expandedCompleteListing &&
      !expandedQualityRejected &&
      isUsenet &&
      archiveFiles.length > 0 &&
      preScore >= 60
    ) {
      const qual = classifyReleaseQuality(cand.title || "", undefined, this.settings.qualityPreference);
      if (qual.points >= 0) {
        const health = this.checkUsenetAvailability(album.id, cand, stage, allowUsenetCheck, startMs, listed.resumed, stage.usenet ? Boolean(listed.healthPending) : undefined);
        if (health === "defer" || health === "pending") {
          return { ...listed, match, healthPending: health === "pending" };
        }
        if (health === "dead") {
          return undefined;
        }
        const healthBonus = health === "available" ? 8 : 0;
        const trackMap: Record<string, TrackFileMapping> = {};
        for (const tr of album.tracks) {
          if (singleOf && tr.id !== singleOf) continue;
          trackMap[tr.id] = {
            track: buildArchiveTrackHint(tr),
            size: 0,
            mime: qual.mime,
            confidence: 0.65,
          };
        }
        archiveFallbacks.push({
          releaseId: candidateRefOf(cand),
          sourceKind: "usenet",
          qualityTier: qual.tier,
          codec: qual.codec,
          mime: qual.mime,
          label: `${qual.label} · Usenet Archive`,
          score: Math.round((preScore * 0.65 + healthBonus) * 10) / 10,
          candidate: cand,
          isArchiveFallback: true,
          tracks: trackMap,
        });
      }
    }
    return undefined;
  }

  private buildTrackSources(
    item: KindItem,
    releases: VerifiedAlbumRelease[],
    excluded: Set<string>
  ): PlayableSource[] {
    const hints = (item.hints || {}) as Record<string, unknown>;
    const durationSec = Number(hints.durationSec || item.fields?.duration || 0) || undefined;
    const sources: PlayableSource[] = [];
    // A record saved before the cover check may hold "X Sings <this artist>": never served,
    // unless the requested album's own title names its artist that way ("Songs of Leonard Cohen").
    const coverOf = String(hints.artistName || item.fields?.artistName || "").trim();
    const albumId = String(item.parentId || hints.albumId || "");
    const requestedAlbumTitle =
      String(hints.albumTitle || item.fields?.albumTitle || "").trim() ||
      (albumId ? this.cache.get<CanonicalAlbum>(`album_v2:${albumId}`)?.title || "" : "");
    const checkCover = Boolean(coverOf) && !hasArtistCoverPhrase(requestedAlbumTitle, coverOf);

    const isFallback = (r: VerifiedAlbumRelease) => Number(Boolean(r.isArchiveFallback || r.isUnconfirmedDebridFallback));
    const isPartial = (r: VerifiedAlbumRelease) => Number(Boolean(r.partial));
    const indexes = [...releases.keys()].sort(
      (a, b) =>
        isFallback(releases[a]) - isFallback(releases[b]) ||
        isPartial(releases[a]) - isPartial(releases[b]) ||
        Number(Boolean(releases[a].superset)) - Number(Boolean(releases[b].superset)) ||
        this.releasePriority(releases[a].sourceKind) - this.releasePriority(releases[b].sourceKind),
    );
    for (const i of indexes) {
      const rel = releases[i];
      if (this.releasePriority(rel.sourceKind) < 0) continue;
      if (excluded.has(rel.releaseId) || excluded.has(`src-${i}-${rel.releaseId}`)) continue;
      if (checkCover && coversRequestedArtist(String(rel.candidate?.title || ""), coverOf)) continue;
      const trackMap = rel.tracks[item.id];
      if (!trackMap) continue;

      const releaseHint: PlayableSource["release"] = {
        candidate: rel.candidate,
      };
      if (rel.isArchiveFallback || rel.isUnconfirmedDebridFallback) {
        // Archive or file-list-less Debrid fallback: send structured release.track
        // for fuzzy scene-track matching instead of a synthetic fileHint (Issue #753).
        const trackHint = trackMap.track || buildTrackHintFromItem(item);
        if (trackHint) {
          releaseHint.track = trackHint;
        }
      } else if (trackMap.isArchiveMember) {
        // Expanded archive member from release_files[].members: pass exact inner member
        // path as release.fileHint only (never fileIndex/file, which select outer NZB files).
        releaseHint.fileHint = trackMap.fileHint || trackMap.file;
      } else {
        if (typeof trackMap.fileIndex === "number") {
          releaseHint.fileIndex = trackMap.fileIndex;
        }
        if (trackMap.file) {
          releaseHint.file = trackMap.file;
        }
        releaseHint.fileHint = trackMap.fileHint || trackMap.file;
      }

      sources.push({
        id: rel.releaseId,
        label: rel.label,
        pattern: "release",
        mime: trackMap.mime || rel.mime,
        // NZB release_files sizes are yEnc-encoded article sums (~2-3% larger than decoded
        // payload bytes), which would trip kindstream's exact-size digest check on Usenet.
        size: rel.sourceKind === "usenet" ? undefined : (trackMap.size > 0 ? trackMap.size : undefined),
        durationSec,
        release: releaseHint,
      });
    }

    return sources;
  }

  /**
   * Resolve a playable video concert (level: "concert", id: "co-*") across video/music-video
   * Newznab categories (2000,2040,2045,3020,5000), Debrid cache check, release_files main-video
   * verification, and on-demand usenet_check — bounded per step like resolveAlbum().
   */
  private resolveConcert(req: KindResolveRequest): KindResolveResponse {
    const item = req.item;
    const concertId = item.id;
    const excluded = new Set(
      (Array.isArray(req.client?.exclude) ? req.client!.exclude : []).map((s) => String(s))
    );

    const current = this.cache.get<CachedConcertResolution>(this.releaseKey(concertCacheKey(concertId)));
    let cached = current && this.canReuseResolution(current) ? current : null;
    if (!cached) {
      const legacy = this.cache.get<CachedConcertResolution>(this.releaseKey(`concert_rel_v2:${concertId}`));
      if (legacy && !legacy.negative && legacy.releases.length > 0) cached = legacy;
    }
    if (cached) {
      if (cached.negative) {
        return { sources: [], ttlSec: this.negativeResponseTtlSec(cached) };
      }
      const sources = this.buildConcertSources(item, cached.releases, excluded);
      if (sources.length > 0) {
        return { sources, ttlSec: 3600 };
      }
      if (excluded.size > 0) {
        this.cache.delete(this.releaseKey(concertCacheKey(concertId)));
        this.cache.delete(this.releaseKey(`concert_rel_v2:${concertId}`));
        this.cache.delete(this.releaseKey(concertStageKey(concertId)));
      } else {
        return { sources: [], ttlSec: NEGATIVE_RESPONSE_EMPTY_TTL_SEC };
      }
    }

    const step = this.stepResolveConcert(concertId, item, excluded, RESOLVE_STEP_BUDGET_MS, true);
    if (!step.done) {
      return {
        pending: true,
        retryInMs: step.retryInMs ?? 250,
        sources: [],
      };
    }
    if (step.inconclusive) return { sources: [], ttlSec: 30 };

    const fresh = this.cache.get<CachedConcertResolution>(this.releaseKey(concertCacheKey(concertId)));
    if (!fresh || fresh.releases.length === 0) {
      return {
        sources: [],
        ttlSec: fresh ? this.negativeResponseTtlSec(fresh) : NEGATIVE_RESPONSE_EMPTY_TTL_SEC,
      };
    }
    return { sources: this.buildConcertSources(item, fresh.releases, excluded), ttlSec: 3600 };
  }

  private loadConcertTarget(concertId: string, item: KindItem): ConcertResolveTarget | null {
    const curated =
      getCuratedConcertById(concertId) ||
      this.cache.get<CuratedConcert>(`concert_meta_v1:${concertId}`);
    if (curated) {
      return {
        id: concertId,
        artistName: curated.artistName,
        title: curated.title,
        year: curated.year,
        filmedYear: curated.filmedYear,
        durationSec: curated.durationSec,
        imdbId: curated.imdbId,
        standaloneTitle: curated.standaloneTitle,
      };
    }
    const hints = (item.hints || {}) as Record<string, unknown>;
    const artistName = String(hints.artistName || item.fields?.artistName || "").trim();
    const title = String(hints.concertTitle || item.title || "").trim();
    if (!title) return null;
    return {
      id: concertId,
      artistName,
      title,
      year: Number(hints.year || item.year || 0),
      filmedYear: Number(hints.filmedYear || hints.year || item.year || 0),
      durationSec: Number(hints.durationSec || item.fields?.duration || 0),
      imdbId: hints.imdbId ? String(hints.imdbId) : undefined,
      standaloneTitle: Boolean(hints.standaloneTitle),
    };
  }

  private searchAndRankConcertCandidates(
    concert: ConcertResolveTarget,
    excluded: Set<string>,
    startMs: number,
    budgetMs: number
  ): {
    ordered: Array<{ cand: SourceCandidate; score: number }>;
    rawCount: number;
    deferredInFlight: boolean;
    incomplete?: boolean;
  } {
    const cleanArtist = concert.artistName.trim();
    const cleanTitle = stripEditionSuffix(concert.title).trim();
    const shortTitle = cleanTitle.split(/[:\-–—]/)[0].trim() || cleanTitle;

    const queries: string[] = [];
    const addQuery = (q: string) => {
      const cleaned = q.replace(/\s+/g, " ").trim();
      if (cleaned && !queries.includes(cleaned)) queries.push(cleaned);
    };

    if (concert.standaloneTitle) {
      // Standalone theatrical concert films (e.g. "Stop Making Sense 1984", "The Last Waltz 1978")
      addQuery(concert.year > 0 ? `${shortTitle} ${concert.year}` : shortTitle);
      if (cleanArtist) addQuery(`${cleanArtist} ${shortTitle}`);
    } else {
      if (cleanArtist) {
        addQuery(`${cleanArtist} ${shortTitle}`);
        if (cleanTitle !== shortTitle) addQuery(`${cleanArtist} ${cleanTitle}`);
        if (concert.year > 0) addQuery(`${cleanArtist} ${shortTitle} ${concert.year}`);
      } else {
        addQuery(concert.year > 0 ? `${cleanTitle} ${concert.year}` : cleanTitle);
      }
    }

    const interactive = budgetMs <= RESOLVE_STEP_BUDGET_MS;
    const byRef = new Map<string, SourceCandidate>();
    const rawCandidates: SourceCandidate[] = [];
    const emptyQueries: string[] = [];
    let hasWellMatched = false;
    let totalRawFromIndexer = 0;
    let incomplete = false;

    const isWellMatched = (cand: SourceCandidate): boolean => {
      if (!isUsenetCandidate(cand) && !cand.cached && !cand.infoHash && !cand.magnet) return false;
      const pre = preScoreConcertCandidate(cand, concert, this.settings.videoQualityPreference, {
        allowUnconfirmedTorrent: true,
      });
      return pre.accepted && pre.score >= 55;
    };

    const prioritizeForMemo = (cands: SourceCandidate[]): SourceCandidate[] => {
      if (cands.length <= SEARCH_MEMO_MAX_CANDIDATES) return cands;
      return [...cands].sort((a, b) => {
        const pa = preScoreConcertCandidate(a, concert, this.settings.videoQualityPreference, { allowUnconfirmedTorrent: true });
        const pb = preScoreConcertCandidate(b, concert, this.settings.videoQualityPreference, { allowUnconfirmedTorrent: true });
        if (pa.accepted !== pb.accepted) return pa.accepted ? -1 : 1;
        return pb.score - pa.score;
      });
    };

    for (let qi = 0; qi < queries.length; qi++) {
      const q = queries[qi];
      if (emptyQueries.some((prev) => isStrictlyNarrowerQuery(prev, q))) {
        continue;
      }
      const elapsed = this.env.now() - startMs;
      if (qi > 0 && interactive) {
        if (elapsed >= 1400) {
          incomplete = true;
          break;
        }
      }
      const timeoutMs = interactive
        ? (qi === 0 ? 2500 : Math.max(800, Math.min(1800, 3200 - elapsed)))
        : 5000;
      const res = this.runMemoizedIndexerSearch(
        concert.id,
        q,
        this.settings.concertNewznabCategories,
        timeoutMs,
        interactive,
        prioritizeForMemo
      );
      if (res.deferredInFlight) {
        if (rawCandidates.length === 0) {
          return { ordered: [], rawCount: 0, deferredInFlight: true };
        }
        incomplete = true;
        break;
      }
      totalRawFromIndexer += res.rawCount;
      if (res.incomplete) incomplete = true;
      if (res.rawCount === 0) {
        emptyQueries.push(q);
      }
      for (const c of res.candidates) {
        const source = releaseSourceOf(c);
        if (source === "plugin" || this.releasePriority(source) < 0) continue;
        const ref = candidateRefOf(c);
        if (excluded.has(ref)) continue;
        if (!byRef.has(ref)) {
          byRef.set(ref, c);
          rawCandidates.push(c);
          if (!hasWellMatched && isWellMatched(c)) {
            hasWellMatched = true;
          }
        }
      }
      if (hasWellMatched) break;
      if (res.errored || res.refused) break;
    }

    if (rawCandidates.length === 0) {
      return { ordered: [], rawCount: totalRawFromIndexer, deferredInFlight: false, incomplete };
    }

    // Batch debrid_check for top 25 video torrent infoHashes sorted by video quality + seeders.
    const torrentCands = rawCandidates
      .filter((c) => Boolean(c.infoHash) && !c.cached)
      .sort((a, b) => {
        const qa = classifyVideoQuality(a.title || "", undefined, this.settings.videoQualityPreference).points;
        const qb = classifyVideoQuality(b.title || "", undefined, this.settings.videoQualityPreference).points;
        if (qb !== qa) return qb - qa;
        return (b.seeders || 0) - (a.seeders || 0);
      });
    const hashesToCheck: string[] = [];
    const seenHash = new Set<string>();
    for (const c of torrentCands) {
      const h = c.infoHash!.toLowerCase();
      if (seenHash.has(h)) continue;
      seenHash.add(h);
      hashesToCheck.push(h);
      if (hashesToCheck.length >= 25) break;
    }
    if (hashesToCheck.length > 0) {
      const checkRes = this.env.sources.resolve({
        kind: "debrid_check",
        infoHashes: hashesToCheck,
      });
      const cachedSet = new Set<string>();
      for (const hit of checkRes?.candidates || []) {
        if (hit.infoHash && hit.cached) cachedSet.add(hit.infoHash.toLowerCase());
      }
      for (const c of rawCandidates) {
        if (c.infoHash && cachedSet.has(c.infoHash.toLowerCase())) {
          c.cached = true;
        }
      }
    }

    const preRanked: Array<{ cand: SourceCandidate; score: number }> = [];
    for (const cand of rawCandidates) {
      const isUsenet = isUsenetCandidate(cand);
      if (!isUsenet && !cand.cached) continue;
      const pre = preScoreConcertCandidate(cand, concert, this.settings.videoQualityPreference);
      if (!pre.accepted) continue;
      preRanked.push({ cand, score: pre.score });
    }

    preRanked.sort((a, b) => b.score - a.score);
    const debridRanked = preRanked.filter((x) => !isUsenetCandidate(x.cand));
    const usenetAll = preRanked.filter((x) => isUsenetCandidate(x.cand));
    const usenetDedup: Array<{ cand: SourceCandidate; score: number }> = [];
    const seenTitle = new Set<string>();
    for (const u of usenetAll) {
      const tk = normalizeText(u.cand.title || "");
      if (tk && seenTitle.has(tk)) continue;
      if (tk) seenTitle.add(tk);
      usenetDedup.push(u);
    }

    const orderedDebrid = debridRanked.slice(0, 6);
    const unconfirmedDebrid: Array<{ cand: SourceCandidate; score: number }> = [];
    if (orderedDebrid.length === 0) {
      for (const cand of rawCandidates) {
        if (isUsenetCandidate(cand) || cand.cached) continue;
        if (!cand.infoHash && !cand.magnet) continue;
        const pre = preScoreConcertCandidate(cand, concert, this.settings.videoQualityPreference, {
          allowUnconfirmedTorrent: true,
        });
        if (!pre.accepted || pre.score < 55) continue;
        unconfirmedDebrid.push({ cand, score: pre.score });
      }
      unconfirmedDebrid.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return (b.cand.seeders || 0) - (a.cand.seeders || 0);
      });
    }

    const ordered = [
      ...orderedDebrid,
      ...usenetDedup.slice(0, MAX_USENET_PROBES),
      ...unconfirmedDebrid.slice(0, 4),
    ].sort((a, b) => this.releasePriority(releaseSourceOf(a.cand)) - this.releasePriority(releaseSourceOf(b.cand)));
    this.env.log(
      "info",
      `resolve-concert: ${concert.id} raw=${rawCandidates.length} debridChecked=${hashesToCheck.length} preRanked=${preRanked.length} debrid=${debridRanked.length} usenet=${usenetDedup.length} unconfirmedDebrid=${Math.min(4, unconfirmedDebrid.length)}`
    );
    return { ordered, rawCount: totalRawFromIndexer, deferredInFlight: false, incomplete };
  }

  private stepResolveConcert(
    concertId: string,
    item: KindItem,
    excluded: Set<string>,
    budgetMs: number,
    allowUsenetCheck: boolean
  ): { done: boolean; verifiedCount: number; retryInMs?: number; inconclusive?: boolean } {
    const startMs = this.env.now();
    const excludedSig = Array.from(excluded).sort().join("|");
    let stage = this.cache.get<ConcertResolveStage>(this.releaseKey(concertStageKey(concertId)));
    if (stage && stage.excludedSig !== excludedSig) {
      stage = null;
    }

    if (!stage) {
      this.cache.sweepLegacyBloat(64);
      const concert = this.loadConcertTarget(concertId, item);
      if (!concert) {
        this.env.log("warn", `resolve-concert: could not load metadata for ${concertId}`);
        return { done: true, verifiedCount: 0, inconclusive: true };
      }

      this.env.log(
        "info",
        `resolve-concert: search ${concert.id} "${concert.artistName} - ${concert.title}" (${concert.year})`
      );
      const searched = this.searchAndRankConcertCandidates(concert, excluded, startMs, budgetMs);
      if (searched.deferredInFlight) {
        return { done: false, verifiedCount: 0, retryInMs: 350 };
      }
      if (searched.incomplete && searched.ordered.length === 0) {
        return this.inconclusive(concertId);
      }
      stage = {
        concert,
        preRanked: searched.ordered.slice(0, MAX_FILE_LIST_PROBES),
        nextIdx: 0,
        verified: [],
        archiveFallbacks: [],
        debridFallbacks: [],
        excludedSig,
        rawCandidateCount: searched.rawCount,
        searchIncomplete: searched.incomplete || undefined,
        usenetChecksUsed: 0,
        usenetCheckDisabled: false,
      };
      this.cache.set(this.releaseKey(concertStageKey(concertId)), stage, STAGE_CACHE_TTL_MS);

      if (stage.preRanked.length === 0) {
        return this.finalizeConcertResolution(concertId, stage);
      }
      if (this.env.now() - startMs >= budgetMs) {
        return { done: false, verifiedCount: 0 };
      }
    }

    while (stage.nextIdx < stage.preRanked.length) {
      const { cand, score: preScore } = stage.preRanked[stage.nextIdx];
      const isResumed = stage.listed?.ref === candidateRefOf(cand);
      const hasHd = stage.verified.some((v) => v.qualityTier === "uhd" || v.qualityTier === "1080p");
      if (stage.verified.length >= MAX_CACHED_RELEASES && hasHd) {
        break;
      }
      if (!isResumed && stage.nextIdx > 0 && this.env.now() - startMs >= budgetMs) {
        if (stage.verified.length > 0) break;
        this.cache.set(this.releaseKey(concertStageKey(concertId)), stage, STAGE_CACHE_TTL_MS);
        return { done: false, verifiedCount: 0 };
      }

      if (!isResumed && isUsenetCandidate(cand) && this.env.now() - startMs >= 900) {
        if (stage.verified.length > 0) break;
        this.cache.set(this.releaseKey(concertStageKey(concertId)), stage, STAGE_CACHE_TTL_MS);
        return { done: false, verifiedCount: 0 };
      }
      if (!isUsenetCandidate(cand) && !cand.cached && this.env.now() - startMs >= 1500) {
        if (stage.verified.length > 0) break;
        this.cache.set(this.releaseKey(concertStageKey(concertId)), stage, STAGE_CACHE_TTL_MS);
        return { done: false, verifiedCount: 0 };
      }
      stage.nextIdx++;
      if (this.probeSingleConcertCandidate(stage, cand, preScore, allowUsenetCheck, startMs)) {
        if (stage.verified.length > 0) break;
        this.cache.set(this.releaseKey(concertStageKey(concertId)), stage, STAGE_CACHE_TTL_MS);
        return { done: false, verifiedCount: 0 };
      }

      // Fast-finish on first verified HD/4K concert film (Debrid or Usenet).
      if (
        stage.verified.some(
          (v) =>
            !v.isArchiveFallback &&
            !v.isUnconfirmedDebridFallback &&
            (v.qualityTier === "uhd" || v.qualityTier === "1080p")
        )
      ) {
        break;
      }
    }

    return this.finalizeConcertResolution(concertId, stage);
  }

  private probeSingleConcertCandidate(
    stage: ConcertResolveStage,
    cand: SourceCandidate,
    preScore: number,
    allowUsenetCheck: boolean,
    startMs: number
  ): boolean {
    const listed = this.listReleaseFiles(stage, cand);
    if (!listed) {
      stage.searchIncomplete = true;
      return false;
    }
    const files = listed.files;
    const isCached = listed.cached;

    const isUsenet = isUsenetCandidate(cand);
    if (!isUsenet && !isCached) return false;
    if (files.length === 0) {
      if (!isUsenet && isCached && preScore >= 60) {
        const qual = classifyVideoQuality(cand.title || "", undefined, this.settings.videoQualityPreference);
        const debridFallbacks = stage.debridFallbacks || (stage.debridFallbacks = []);
        debridFallbacks.push({
          releaseId: candidateRefOf(cand),
          sourceKind: "debrid",
          qualityTier: qual.tier,
          codec: qual.codec,
          mime: qual.mime,
          label: `${qual.label} · Debrid`,
          score: Math.round(preScore * 0.65 * 10) / 10,
          candidate: { ...cand, cached: true },
          isUnconfirmedDebridFallback: true,
          size: 0,
        });
      }
      return false;
    }

    const match = matchConcertReleaseFiles(cand.title || "", files, this.settings.videoQualityPreference);
    if (match.matched && match.file) {
      let healthBonus = 0;
      if (isUsenet) {
        const health = this.checkUsenetAvailability(
          stage.concert.id,
          cand,
          stage as unknown as ResolveStage,
          allowUsenetCheck,
          startMs,
          listed.resumed
        );
        if (health === "defer") return this.deferProbe(stage, listed);
        if (health === "dead") return false;
        if (health === "available") healthBonus = 8;
      }
      const srcTag = isUsenet ? (match.file.isArchiveMember ? "Usenet Archive" : "Usenet") : "Debrid";
      const archivePenalty = match.file.isArchiveMember ? -3 : 0;
      stage.verified.push({
        releaseId: candidateRefOf(cand),
        sourceKind: isUsenet ? "usenet" : "debrid",
        qualityTier: match.quality.tier,
        codec: match.quality.codec,
        mime: match.quality.mime,
        label: `${match.quality.label} · ${srcTag}`,
        score: Math.round((preScore + healthBonus + archivePenalty + match.quality.points * 0.5) * 10) / 10,
        candidate: isUsenet ? cand : { ...cand, cached: true },
        isArchiveMember: match.file.isArchiveMember,
        fileIndex: match.file.isArchiveMember ? undefined : match.file.index,
        file: match.file.isArchiveMember ? undefined : match.file.path,
        fileHint: match.file.path,
        size: match.file.size,
      });
      return false;
    }

    const expandedHasVideo = files.some(
      (f) =>
        Array.isArray(f.members) &&
        f.members.some((m) => Boolean(m?.path && videoFormatOfPath(m.path)))
    );
    // Archive-packed Usenet fallback when NZB lists RAR volumes without expanded video members.
    if (
      stage.verified.length === 0 &&
      !expandedHasVideo &&
      isUsenet &&
      files.some((f) => isArchivePath(f.path)) &&
      preScore >= 65
    ) {
      const health = this.checkUsenetAvailability(
        stage.concert.id,
        cand,
        stage as unknown as ResolveStage,
        allowUsenetCheck,
        startMs,
        listed.resumed
      );
      if (health === "defer") return this.deferProbe(stage, listed);
        if (health === "dead") return false;
      const healthBonus = health === "available" ? 8 : 0;
      const qual = classifyVideoQuality(cand.title || "", undefined, this.settings.videoQualityPreference);
      stage.archiveFallbacks.push({
        releaseId: candidateRefOf(cand),
        sourceKind: "usenet",
        qualityTier: qual.tier,
        codec: qual.codec,
        mime: qual.mime,
        label: `${qual.label} · Usenet Archive`,
        score: Math.round((preScore * 0.65 + healthBonus) * 10) / 10,
        candidate: cand,
        isArchiveFallback: true,
        size: 0,
      });
    }
    return false;
  }

  private finalizeConcertResolution(
    concertId: string,
    stage: ConcertResolveStage
  ): { done: boolean; verifiedCount: number; retryInMs?: number; inconclusive?: boolean } {
    stage.verified.sort((a, b) => this.releasePriority(a.sourceKind) - this.releasePriority(b.sourceKind) || b.score - a.score);
    let finalReleases: VerifiedConcertRelease[];
    if (stage.verified.length > 0) {
      finalReleases = stage.verified.slice(0, MAX_CACHED_RELEASES);
    } else {
      const archiveFallbacks = [...(stage.archiveFallbacks || [])].sort((a, b) => b.score - a.score);
      const debridFallbacks = [...(stage.debridFallbacks || [])].sort((a, b) => b.score - a.score);
      finalReleases = [...archiveFallbacks.slice(0, 2), ...debridFallbacks.slice(0, 2)]
        .sort((a, b) => this.releasePriority(a.sourceKind) - this.releasePriority(b.sourceKind))
        .slice(0, 3);
    }
    if (finalReleases.length === 0 && stage.searchIncomplete) {
      // Nothing playable among what the indexers had answered so far: no verdict yet.
      this.cache.delete(this.releaseKey(concertStageKey(concertId)));
      return this.inconclusive(concertId);
    }

    const now = this.env.now();
    const negTtlMs =
      (stage.rawCandidateCount || 0) > 0
        ? NEGATIVE_UNMATCHED_CACHE_TTL_MS
        : NEGATIVE_EMPTY_CACHE_TTL_MS;
    const ttlMs = finalReleases.length > 0 ? ALBUM_CACHE_TTL_MS : negTtlMs;
    const record: CachedConcertResolution = {
      concertId,
      resolvedAt: now,
      expiresAt: now + ttlMs,
      releases: finalReleases,
      negative: finalReleases.length === 0,
      completedSearch: finalReleases.length === 0 || undefined,
    };
    this.cache.set(this.releaseKey(concertCacheKey(concertId)), record, ttlMs);
    this.cache.delete(this.releaseKey(concertStageKey(concertId)));

    this.env.log(
      "info",
      `resolve-concert: done ${concertId} verified=${finalReleases.length} labels=${finalReleases.map((v) => v.label).join(", ")}`
    );
    return { done: true, verifiedCount: finalReleases.length };
  }

  private buildConcertSources(
    item: KindItem,
    releases: VerifiedConcertRelease[],
    excluded: Set<string>
  ): PlayableSource[] {
    const hints = (item.hints || {}) as Record<string, unknown>;
    const durationSec = Number(hints.durationSec || item.fields?.duration || 0) || undefined;
    const sources: PlayableSource[] = [];

    const indexes = [...releases.keys()].sort(
      (a, b) => this.releasePriority(releases[a].sourceKind) - this.releasePriority(releases[b].sourceKind),
    );
    for (const i of indexes) {
      const rel = releases[i];
      if (this.releasePriority(rel.sourceKind) < 0) continue;
      if (excluded.has(rel.releaseId) || excluded.has(`src-${i}-${rel.releaseId}`)) continue;
      const releaseHint: PlayableSource["release"] = {
        candidate: rel.candidate,
      };
      if (rel.isArchiveFallback || rel.isUnconfirmedDebridFallback) {
        // Video archive or file-list-less Debrid fallback: omit synthetic fileHint so Ether's
        // video selection engine picks the main concert video file automatically.
      } else if (rel.isArchiveMember) {
        releaseHint.fileHint = rel.fileHint || rel.file;
      } else {
        if (typeof rel.fileIndex === "number") {
          releaseHint.fileIndex = rel.fileIndex;
        }
        if (rel.file) {
          releaseHint.file = rel.file;
        }
        releaseHint.fileHint = rel.fileHint || rel.file;
      }

      sources.push({
        id: rel.releaseId,
        label: rel.label,
        pattern: "release",
        mime: rel.mime || "video/x-matroska",
        size: rel.sourceKind === "usenet" ? undefined : (rel.size > 0 ? rel.size : undefined),
        durationSec,
        release: releaseHint,
      });
    }

    return sources;
  }

  /**
   * POST /ether/v1/kinds/music/match
   * Scores candidate releases against an album, track, or video concert item (matcher capability).
   */
  matchCandidates(req: KindMatchRequest): { matches: KindMatchScore[] } {
    const item = req.item;
    const hints = (item?.hints || {}) as Record<string, unknown>;

    if (item?.level === "concert" || String(item?.id || "").startsWith("co-")) {
      const target = this.loadConcertTarget(item.id, item) || {
        id: item.id,
        artistName: String(hints.artistName || item.fields?.artistName || "").trim(),
        title: String(hints.concertTitle || item.title || "").trim(),
        year: Number(hints.year || item.year || 0),
        filmedYear: Number(hints.filmedYear || hints.year || item.year || 0),
        durationSec: Number(hints.durationSec || item.fields?.duration || 0),
        standaloneTitle: Boolean(hints.standaloneTitle),
      };
      const matches: KindMatchScore[] = [];
      for (const cand of req.candidates || []) {
        const pre = preScoreConcertCandidate(cand, target, this.settings.videoQualityPreference);
        const normScore = pre.accepted ? Math.max(0.05, Math.min(1, pre.score / 120)) : 0.05;
        matches.push({
          candidateRef: candidateRefOf(cand),
          score: Math.round(normScore * 100) / 100,
          reasons: pre.reasons,
        });
      }
      matches.sort((a, b) => b.score - a.score);
      return { matches };
    }

    const artistName = String(hints.artistName || item?.fields?.artistName || "").trim();
    const albumTitle = String(hints.albumTitle || item?.fields?.albumTitle || item?.title || "").trim();
    const year = Number(hints.year || item?.year || 0);
    const releaseType = String(hints.releaseType || item?.fields?.releaseType || "album") as ReleaseType;
    const durationSec = Number(hints.durationSec || item?.fields?.duration || 0);

    const matches: KindMatchScore[] = [];
    for (const cand of req.candidates || []) {
      const pre = preScoreAlbumCandidate(
        cand,
        { artistName, title: albumTitle, year, releaseType, durationSec },
        this.settings.qualityPreference
      );
      const normScore = pre.accepted ? Math.max(0.05, Math.min(1, pre.score / 115)) : 0.05;
      matches.push({
        candidateRef: candidateRefOf(cand),
        score: Math.round(normScore * 100) / 100,
        reasons: pre.reasons,
      });
    }
    matches.sort((a, b) => b.score - a.score);
    return { matches };
  }
}
