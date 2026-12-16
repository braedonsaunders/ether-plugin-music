import { md5 } from "./md5.ts";
import type { HostEnv, KindChangePage, KindItem, KindPage, PlayableSource, QualityPreference } from "./types.ts";

const root = "subsonic-source:";
const authSecret = "subsonicSourceRequest";
const pageSize = 50;

export const subsonicSourceID = "subsonic-source";

interface RemoteTrack {
  id: string;
  title: string;
  artist?: string;
  track?: number;
  discNumber?: number;
  duration?: number;
  size?: number;
  suffix?: string;
  contentType?: string;
  musicBrainzId?: string;
  isrc?: string[];
}

interface RemoteAlbum {
  id: string;
  name: string;
  artist?: string;
  artistId?: string;
  coverArt?: string;
  year?: number;
  genre?: string;
  musicBrainzId?: string;
  song?: RemoteTrack[];
}

interface RemoteArtist {
  id: string;
  name: string;
  coverArt?: string;
}

interface Reply {
  status: string;
  musicFolders?: { musicFolder?: RemoteArtist[] };
  albumList2?: { album?: RemoteAlbum[] };
  album?: RemoteAlbum;
  artists?: { index?: Array<{ artist?: RemoteArtist[] }> };
  indexes?: { lastModified?: number };
  scanStatus?: { scanning?: boolean; count?: number; lastScan?: string };
}

interface ImportCursor {
  scope: string;
  generation: string;
  stamp: string;
  phase: "existing" | "albums" | "retire";
  cursor: string;
  folder: number;
  offset: number;
  skip: number;
}

interface TrackCopy {
  scope: string;
  generation: string;
  remoteID: string;
  track: RemoteTrack;
}

function titleKey(value: unknown): string {
  return typeof value === "string" ? value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase() : "";
}

function albumKey(artist: unknown, album: unknown): string {
  return md5(JSON.stringify([titleKey(artist), titleKey(album)]));
}

function trackKey(title: unknown, disc: unknown, track: unknown): string {
  return JSON.stringify([titleKey(title), Number(disc) || 1, Number(track) || 0]);
}

function mbid(value: unknown): string {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : "";
}

export class SubsonicSource {
  private readonly address: string;
  private readonly origin: string;
  private readonly folders: string[];
  private readonly enabled: boolean;

  constructor(private readonly env: HostEnv, settings: Record<string, unknown>) {
    const address = String(settings.subsonicSourceAddress || "").trim().replace(/\/+$/, "");
    const parsed = /^(https?:\/\/[a-z0-9.:[\]-]+)(\/[^?#\\\s]*)?$/i.exec(address);
    this.address = parsed ? address : "";
    this.origin = parsed?.[1] || "";
    this.folders = Array.isArray(settings.subsonicSourceFolders)
      ? [...new Set(settings.subsonicSourceFolders.filter((id): id is string => typeof id === "string" && id.length <= 128))].sort()
      : [];
    this.enabled = settings["integration.subsonic-source.enabled"] !== false;
  }

  private get configured(): boolean {
    return this.enabled && !!this.address;
  }

  get available(): boolean { return this.configured; }

  private get scope(): string {
    return md5(JSON.stringify([this.address, this.folders]));
  }

  private read<T>(key: string): T | undefined {
    const value = this.env.kv.get(root + key);
    return value === null ? undefined : JSON.parse(value) as T;
  }

  private put(key: string, value: unknown): void {
    this.env.kv.put(root + key, JSON.stringify(value));
  }

  private url(endpoint: string, args: Record<string, string | number> = {}): string {
    const query = Object.entries({ v: "1.16.1", c: "Ether", ...args })
      .map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
    return `${this.address}/rest/${endpoint}.view?${query}&_ether_query_secret=${authSecret}`;
  }

  private authorize(): void {
    const user = this.env.secret?.get("subsonicSourceUser");
    const password = this.env.secret?.get("subsonicSourcePassword");
    if (!user || !password || !this.env.secret) throw new Error("subsonic_sign_in");
    const salt = md5(`${this.env.now()}:${Math.random()}:${Math.random()}`);
    this.env.secret.set(authSecret, JSON.stringify({
      origin: this.origin, query: { u: user, s: salt, t: md5(password + salt) },
    }), 30 * 86400);
  }

  private request(endpoint: string, args: Record<string, string | number> = {}): Reply {
    try {
      const res = this.env.http.fetch({ url: this.url(endpoint, { ...args, f: "json" }), timeoutMs: 2500 });
      if (res.status === 200) {
        const reply = JSON.parse(res.body)["subsonic-response"] as Reply | undefined;
        if (reply?.status === "ok") return reply;
      }
    } catch {
      // Upstream errors and bodies can contain sign-in information.
    }
    throw new Error("subsonic_no_reply");
  }

  setup(): { ok: boolean; options?: Record<string, Array<{ value: string; label: string }>> } {
    if (!this.address) return { ok: false };
    try {
      this.authorize();
      this.request("ping");
      const folders = this.request("getMusicFolders").musicFolders?.musicFolder ?? [];
      return { ok: true, options: {
        subsonicSourceFolders: folders.slice(0, 500).map(folder => ({ value: String(folder.id), label: folder.name })),
      } };
    } catch {
      return { ok: false };
    }
  }

  private stamp(previous: string): string | undefined {
    const [prior = "0", priorScan = ""] = previous.split("|", 2);
    let scan = "";
    try {
      const status = this.request("getScanStatus").scanStatus;
      if (status?.scanning) return undefined;
      if (status) scan = status.lastScan ?? String(status.count ?? "");
    } catch { /* Scan status is optional. */ }

    let modified = Number(prior) || 0;
    // Only one index check is needed: the Subsonic timestamp describes the
    // server's media index; the folder argument narrows returned rows.
    try {
      const indexes = this.request("getIndexes", {
        ifModifiedSince: modified,
        ...(this.folders.length ? { musicFolderId: this.folders[0] } : {}),
      }).indexes;
      modified = indexes?.lastModified || modified;
    } catch {
      if (!scan) return undefined;
    }
    return `${modified}|${scan || priorScan}`;
  }

  changes(token: string): KindChangePage {
    const done = (state: string): KindChangePage => ({ complete: true, nextCursor: state });
    if (!this.configured) return done("idle");
    let state: ImportCursor;
    if (token.startsWith("{")) {
      state = JSON.parse(token) as ImportCursor;
      if (state.scope !== this.scope) return done("idle");
    } else {
      try { this.authorize(); } catch { return done(token || "idle"); }
      const previous = token.startsWith(this.scope + ":") ? token.slice(this.scope.length + 1) : "";
      const stamp = this.stamp(previous);
      if (stamp === undefined || (previous && stamp === previous)) return done(token || "idle");
      state = {
        scope: this.scope, generation: md5(`${this.env.now()}:${Math.random()}`), stamp,
        phase: this.env.kinds ? "existing" : "albums", cursor: "", folder: 0, offset: 0, skip: 0,
      };
    }

    const checkpoint = (upserts: KindItem[] = []): KindChangePage =>
      ({ upserts, complete: false, checkpoint: true, nextCursor: JSON.stringify(state) });

    if (state.phase === "existing" && this.env.kinds) {
      const page = this.env.kinds.items("music", state.cursor, 250);
      for (const item of page.items) this.indexExisting(state.generation, item);
      state.cursor = page.nextCursor || "";
      if (!state.cursor) state.phase = "albums";
      return checkpoint();
    }

    if (state.phase === "retire") {
      const page = this.env.kinds?.items("music", state.cursor, 250);
      const deletes = (page?.items ?? []).filter(item =>
        item.id.startsWith("ss-") && this.read<string>(`seen:${item.id}`) !== state.generation).map(item => item.id);
      state.cursor = page?.nextCursor || "";
      if (state.cursor) return { ...checkpoint(), deletes };
      this.put("active", state.generation);
      this.env.kv.delete(root + "pending");
      return { deletes, complete: true, nextCursor: this.scope + ":" + state.stamp };
    }

    const folder = this.folders[state.folder];
    const args = folder === undefined ? {} : { musicFolderId: folder };
    const pageKey = `page:${state.scope}:${state.generation}`;
    let page = this.read<{ folder: number; offset: number; albums: RemoteAlbum[] }>(pageKey);
    if (!page || page.folder !== state.folder || page.offset !== state.offset) {
      if (!state.offset) {
        // getArtists is per folder and optional for servers with large indexes.
        // Album metadata still gives each record its artist if this call fails.
        let artists: RemoteArtist[] = [];
        try {
          artists = this.request("getArtists", args).artists?.index?.flatMap(letter => letter.artist ?? []) ?? [];
        } catch { /* Album artist metadata remains available. */ }
        for (const artist of artists.slice(0, 1000)) {
          if (artist.coverArt) this.put(`artist-art:${state.scope}:${String(artist.id)}`, artist.coverArt);
        }
      }
      page = { folder: state.folder, offset: state.offset, albums: this.request("getAlbumList2", {
        type: "alphabeticalByName", size: pageSize, offset: state.offset, ...args,
      }).albumList2?.album ?? [] };
      this.put(pageKey, page);
    }
    const summary = page.albums[state.skip];
    if (summary) {
      this.put("pending", state.generation);
      const album = this.request("getAlbum", { id: summary.id }).album;
      if (!album || !Array.isArray(album.song)) throw new Error("subsonic_album_unavailable");
      state.skip++;
      return checkpoint(this.importAlbum(state, album));
    }
    state.skip = 0;
    if (page.albums.length >= pageSize) {
      state.offset += pageSize;
    } else if (state.folder + 1 < this.folders.length) {
      state.folder++;
      state.offset = 0;
    } else {
      state.phase = "retire";
      this.env.kv.delete(root + pageKey);
    }
    return checkpoint();
  }

  private indexExisting(generation: string, item: KindItem): void {
    if (item.id.startsWith("ss-") || item.level !== "track" || !item.parentId) return;
    const hints = item.hints ?? {};
    const artist = hints.artistName ?? item.fields?.artistName;
    const album = hints.albumTitle ?? item.fields?.albumTitle;
    if (!titleKey(artist) || !titleKey(album)) return;
    const canonical = this.readExistingAlbum(item.parentId);
    const release = canonical?.releaseMbid;
    const key = albumKey(artist, album);
    this.noteExisting(generation, key, item);
    if (mbid(release)) this.noteExisting(generation, release!, item);
  }

  private readExistingAlbum(id: string): { releaseMbid?: string } | undefined {
    const value = this.env.kv.get(`album_v2:${id}`);
    return value === null ? undefined : JSON.parse(value).v;
  }

  private noteExisting(generation: string, key: string, item: KindItem): void {
    const index = `match:${key}`;
    const record = this.read<{ generation: string; tracks: Record<string, Record<string, string>> }>(index);
    const tracks = record?.generation === generation ? record.tracks : {};
    const group = tracks[item.parentId!] ?? {};
    const identity = trackKey(item.title, item.hints?.disc ?? item.fields?.disc, item.hints?.trackNumber ?? item.index);
    group[identity] = group[identity] && group[identity] !== item.id ? "" : item.id;
    tracks[item.parentId!] = group;
    this.put(index, { generation, tracks });
  }

  private match(state: ImportCursor, album: RemoteAlbum): Record<string, string> | undefined {
    const keys = album.song!.map(track => trackKey(track.title, track.discNumber, track.track));
    if (!keys.length || new Set(keys).size !== keys.length) return;
    for (const key of [mbid(album.musicBrainzId), albumKey(album.artist, album.name)].filter(Boolean)) {
      const entry = this.read<{ generation: string; tracks: Record<string, Record<string, string>> }>(`match:${key}`);
      if (entry?.generation !== state.generation) continue;
      const matches = Object.values(entry.tracks).filter(group =>
        Object.keys(group).length === keys.length && keys.every(track => !!group[track]));
      if (matches.length === 1) return matches[0];
    }
  }

  private importAlbum(state: ImportCursor, album: RemoteAlbum): KindItem[] {
    const artistName = album.artist?.trim();
    if (!artistName || !album.name?.trim() || !album.id) return [];
    const artistID = "ss-artist-" + md5(this.address + ":" + (album.artistId || titleKey(artistName)));
    const albumID = "ss-album-" + md5(this.address + ":" + album.id);
    const cover = album.coverArt ? this.url("getCoverArt", { id: album.coverArt, size: 640 }) : undefined;
    const art = cover ? [{ role: "poster", url: cover }, { role: "thumb", url: cover }] : undefined;
    const fields = { artistName, albumTitle: album.name, genres: album.genre ? [album.genre] : [] };
    const matched = this.match(state, album);
    const artistCover = album.artistId && this.read<string>(`artist-art:${state.scope}:${album.artistId}`);
    const items: KindItem[] = matched ? [] : [
      { id: artistID, level: "artist", title: artistName, art: artistCover
        ? [{ role: "poster", url: this.url("getCoverArt", { id: artistCover, size: 640 }) }] : undefined },
      { id: albumID, parentId: artistID, level: "album", title: album.name, year: album.year,
        childCount: album.song!.length, art, fields },
    ];
    for (const [index, track] of album.song!.entries()) {
      if (!track.id || !track.title?.trim()) continue;
      const disc = track.discNumber || 1;
      const trackNumber = track.track || index + 1;
      const id = matched?.[trackKey(track.title, track.discNumber, track.track)] ||
        "ss-track-" + md5(this.address + ":" + track.id);
      // Pick one copy deterministically if the same album exists in multiple folders.
      const previous = this.read<TrackCopy>(`track:${id}`);
      if (previous?.generation !== state.generation || previous.remoteID >= track.id) {
        this.put(`track:${id}`, { ...stateCopy(state), remoteID: track.id, track });
      }
      if (!matched) items.push({
        id, level: "track", parentId: albumID, index: index + 1, title: track.title,
        year: album.year, playable: true, art, fields: { ...fields, artistName: track.artist || artistName, duration: track.duration, disc },
        hints: { ...fields, albumId: albumID, durationSec: track.duration, trackNumber, disc, trackCount: album.song!.length },
      });
    }
    if (!matched) {
      const tracks = items.filter(item => item.level === "track");
      const canonical = {
        id: albumID, deezerAlbumId: 0, artistId: artistID, deezerArtistId: 0, artistName,
        title: album.name, year: album.year || 0, releaseDate: "", releaseType: "album",
        genres: fields.genres, label: "", fans: 0, curation: [], releaseMbid: mbid(album.musicBrainzId),
        durationSec: tracks.reduce((sum, item) => sum + (Number(item.fields?.duration) || 0), 0),
        trackCount: tracks.length, discCount: Math.max(1, ...tracks.map(item => Number(item.hints?.disc) || 1)),
        coverXL: cover || "", coverBig: cover || "",
        tracks: tracks.map(item => ({
          id: item.id, deezerTrackId: 0, title: item.title, disc: item.hints?.disc,
          trackNumber: item.hints?.trackNumber, durationSec: Number(item.fields?.duration) || 0,
          explicit: false, artistName: item.fields?.artistName,
        })),
      };
      this.env.kv.put(`album_v2:${albumID}`, JSON.stringify({ v: canonical, exp: this.env.now() + 365 * 86400_000 }));
    }
    for (const item of items) {
      this.put(`seen:${item.id}`, state.generation);
      this.put(`item:${item.id}`, { scope: state.scope, item });
      this.put(`child:${item.parentId || "root"}:${item.id}`, state.generation);
    }
    return items;
  }

  item(id: string): KindItem | undefined {
    if (!this.configured || !id.startsWith("ss-")) return;
    const generation = this.read<string>(`seen:${id}`);
    if (generation !== this.read<string>("active") && generation !== this.read<string>("pending")) return;
    const entry = this.read<{ scope: string; item: KindItem }>(`item:${id}`);
    if (entry?.scope === this.scope) return entry.item;
  }

  browse(parent: string, cursor: string, limit: number): KindPage {
    if (!this.configured) return { items: [] };
    const keys = this.env.kv.list(root + `child:${parent || "root"}:`);
    const active = this.read<string>("active");
    const pending = this.read<string>("pending");
    const entries = keys.filter(key => {
      const generation = this.read<string>(key.slice(root.length));
      return generation === active || generation === pending;
    });
    const offset = Math.max(0, Number(cursor) || 0);
    const size = Math.max(1, Math.min(200, limit || 200));
    return {
      items: entries.slice(offset, offset + size).flatMap(key => {
        const item = this.item(key.slice(key.lastIndexOf(":") + 1));
        return item ? [item] : [];
      }),
      nextCursor: offset + size < entries.length ? String(offset + size) : undefined,
    };
  }

  resolve(item: KindItem, quality: QualityPreference, stream = false): PlayableSource | undefined {
    if (!this.configured || item.level !== "track") return;
    const copy = this.read<TrackCopy>(`track:${item.id}`);
    if (!copy || copy.scope !== this.scope) return;
    if (copy.generation !== this.read<string>("active") && copy.generation !== this.read<string>("pending")) return;
    const { track, remoteID } = copy;
    const suffix = track.suffix?.toLowerCase() || "";
    const lossless = /^(flac|alac|wav|aiff|ape|wv)$/.test(suffix);
    if (quality === "lossless_only" && !lossless) return;
    if (quality === "lossless_only" && stream) return;
    const original = !stream && (lossless || /^(mp3|aac|m4a|ogg|opus)$/.test(suffix));
    const mime = original && /^audio\/[a-z0-9.+-]+$/i.test(track.contentType || "")
      ? track.contentType! : original ? "application/octet-stream" : "audio/mpeg";
    return {
      id: original ? subsonicSourceID : subsonicSourceID + "-stream", label: "Subsonic", pattern: "range", mime,
      url: original ? this.url("download", { id: remoteID }) : this.url("stream", { id: remoteID, format: "mp3" }),
      size: original ? track.size : undefined,
      durationSec: track.duration,
    };
  }
}

function stateCopy(state: ImportCursor): Pick<TrackCopy, "scope" | "generation"> {
  return { scope: state.scope, generation: state.generation };
}
