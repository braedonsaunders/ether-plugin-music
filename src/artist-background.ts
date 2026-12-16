import { DAY_MS, KVCache, rethrowHostFault } from "./kv.ts";
import type { HostEnv, KindArtRef } from "./types.ts";

const API = "https://www.theaudiodb.com/api/v2/json";
const RATE_BUCKET = "rl:theaudiodb";
const MBID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface AudioDBArtist {
  strArtist?: string;
  strMusicBrainzID?: string;
  strArtistFanart?: string | null;
  strArtistFanart2?: string | null;
  strArtistFanart3?: string | null;
  strArtistFanart4?: string | null;
}

interface Background {
  mbid?: string;
  url?: string;
}

function artistNameKey(name: string): string {
  return name.normalize("NFC").trim().toLowerCase();
}

export class ArtistBackgrounds {
  private readonly read = new Map<number, Background | null>();

  constructor(private env: HostEnv, private cache: KVCache, private enabled: boolean) {}

  cached(id: number): KindArtRef | undefined {
    if (!this.enabled || !id) return undefined;
    const url = this.entry(id)?.url;
    // TheAudioDB's full artist fanart is 1280 × 720.
    return url ? { role: "backdrop", url, width: 1280, height: 720 } : undefined;
  }

  private entry(id: number): Background | null {
    if (!this.read.has(id)) {
      this.read.set(id, this.cache.get<Background>(`artist-background:v1:${id}`));
    }
    return this.read.get(id) ?? null;
  }

  rememberMbid(id: number, value?: string): void {
    if (this.enabled && id && value && MBID.test(value)) {
      this.cache.set(`artist-mbid:v1:${id}`, value.toLowerCase(), 180 * DAY_MS);
    }
  }

  // Only detail and container expansion call this. Everything else reads KV.
  open(id: number, name: string): void {
    if (!this.enabled || !id) return;
    const mbid = this.cache.get<string>(`artist-mbid:v1:${id}`) ?? undefined;
    const cached = this.entry(id);
    if (cached && (!mbid || cached.mbid === mbid)) return;

    const exactName = artistNameKey(name);
    if (!mbid && (!exactName || /^(?:unknown artist|various artists|artist(?: \d+)?)$/.test(exactName))) return;

    try {
      const apiKey = this.env.secret?.get("audioDBKey")?.trim();
      // Stay below the paid API's 100 requests/minute, leaving room for shared use.
      if (!apiKey || !this.cache.tryAcquireRateSlot(RATE_BUCKET, 30, 60_000)) return;

      const path = mbid ? `lookup/artist_mb/${mbid}` : `search/artist/${encodeURIComponent(name.trim())}`;
      const response = this.env.http.fetch({
        method: "GET",
        url: `${API}/${path}`,
        headers: { Accept: "application/json", "X-API-KEY": apiKey },
        timeoutMs: 750,
      });
      if (response.status === 429 || response.status === 503) {
        this.cache.setCooldown(RATE_BUCKET, 60_000);
        return;
      }
      if (response.status !== 200) return;

      const data = JSON.parse(response.body) as { lookup?: AudioDBArtist[] | null; search?: AudioDBArtist[] | null };
      const artists = mbid ? data.lookup : data.search;
      // A malformed reply or temporary failure must stay retryable.
      if (artists !== null && !Array.isArray(artists)) return;
      const matches = (artists ?? []).filter((artist) => mbid
        ? artist?.strMusicBrainzID?.toLowerCase() === mbid
        : artistNameKey(artist?.strArtist ?? "") === exactName);
      const artist = matches.length === 1 ? matches[0] : undefined;
      const url = [artist?.strArtistFanart, artist?.strArtistFanart2, artist?.strArtistFanart3, artist?.strArtistFanart4]
        .find((image): image is string => typeof image === "string" &&
          /^https:\/\/(?:www\.)?theaudiodb\.com\/images\/media\/artist\/fanart\/[^/?#\s]+\.(?:jpe?g|png)$/i.test(image));
      const found: Background = { mbid, url };
      this.cache.set(`artist-background:v1:${id}`, found, (url ? 90 : 14) * DAY_MS);
      this.read.set(id, found);
    } catch (error) {
      rethrowHostFault(error);
    }
  }
}
