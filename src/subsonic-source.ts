import { md5 } from "./md5.ts";
import type { HostEnv, KindChangePage, KindItem, KindPage, PlayableSource, QualityPreference } from "./types.ts";

const root = "subsonic-source:";
const authSecret = "subsonicSourceRequest";
const pageSize = 50;

interface CachedItem {
  scope: string;
  generation: string;
  item: KindItem;
}

interface MatchIndex {
  generation: string;
  tracks: Record<string, Record<string, string>>;
  releases: Record<string, string>;
}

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
  emitOffset?: number;
}

interface TrackCopy {
  scope: string;
  generation: string;
  remoteID: string;
  track: Pick<RemoteTrack, "suffix" | "contentType" | "duration" | "size">;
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
  private readonly shards = new Map<string, Record<string, unknown>>();
  private readonly dirtyShards = new Set<string>();
  private activeGeneration?: string;
  private pendingGeneration?: string;
  private connection?: string;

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

  get hasIndex(): boolean { return !!(this.read<string>("active") || this.read<string>("pending")); }

  private get scope(): string {
    this.connection ??= this.read<string>("connection") ?? "";
    return md5(JSON.stringify([this.address, this.folders, this.connection]));
  }

  private read<T>(key: string): T | undefined {
    const value = this.env.kv.get(root + key);
    return value === null ? undefined : JSON.parse(value) as T;
  }

  private put(key: string, value: unknown): void {
    this.env.kv.put(root + key, JSON.stringify(value));
  }

  private bucket(table: string, id: string): Record<string, unknown> {
    const key = `index:${table}:${md5(id).slice(0, 2)}`;
    let values = this.shards.get(key);
    if (!values) {
      values = Object.assign(Object.create(null), this.read<Record<string, unknown>>(key));
      this.shards.set(key, values!);
    }
    return values!;
  }

  private lookup<T>(table: string, id: string): T | undefined {
    return this.bucket(table, id)[id] as T | undefined;
  }

  private store(table: string, id: string, value: unknown): void {
    const values = this.bucket(table, id);
    if (value === undefined) delete values[id];
    else values[id] = value;
    this.dirtyShards.add(`index:${table}:${md5(id).slice(0, 2)}`);
  }

  private flush(): void {
    for (const key of this.dirtyShards) this.put(key, this.shards.get(key));
    this.dirtyShards.clear();
  }

  private url(endpoint: string, args: Record<string, string | number> = {}): string {
    const query = Object.entries({
      v: "1.16.1", c: "Ether",
      ...(endpoint === "getCoverArt" ? { etherArtwork: this.connection ?? "" } : {}),
      ...args,
    })
      .map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
    return `${this.address}/rest/${endpoint}.view?${query}&_ether_query_secret=${authSecret}`;
  }

  private authorize(): void {
    const user = this.env.secret?.get("subsonicSourceUser");
    const password = this.env.secret?.get("subsonicSourcePassword");
    if (!user || !password || !this.env.secret) throw new Error("subsonic_sign_in");
    const salt = md5(`${this.env.now()}:${Math.random()}:${Math.random()}`);
    let existing: { origin?: string; query?: { u?: string; s?: string; t?: string } } = {};
    try {
      existing = JSON.parse(this.env.secret.get(authSecret) || "{}");
    } catch { /* The previous sign-in may have expired. */ }
    const oldSalt = existing.query?.s;
    if (existing.origin !== this.origin || existing.query?.u !== user ||
        !oldSalt || existing.query?.t !== md5(password + oldSalt)) {
      this.connection = md5(salt + ":" + Math.random());
      this.put("connection", this.connection);
    }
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
      if (status?.lastScan) return `0|${status.lastScan}`;
      if (status) scan = String(status.count ?? "");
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
    const removing = !this.configured;
    if (removing && !this.hasIndex) return done("idle");
    let state: ImportCursor;
    if (token.startsWith("{")) {
      state = JSON.parse(token) as ImportCursor;
      if ((!removing && state.scope !== this.scope) || (removing && state.scope !== "removed")) {
        return this.changes("");
      }
    } else if (removing) {
      state = { scope: "removed", generation: "removed", stamp: "", phase: "retire",
        cursor: "", folder: 0, offset: 0, skip: 0 };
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

    const checkpoint = (upserts: KindItem[] = []): KindChangePage => {
      this.flush();
      return { upserts, complete: false, checkpoint: true, nextCursor: JSON.stringify(state) };
    };

    if (state.phase === "existing" && this.env.kinds) {
      const page = this.env.kinds.items("music", state.cursor, 250);
      for (const item of page.items) this.indexExisting(state.generation, item);
      state.cursor = page.nextCursor || "";
      if (!state.cursor) state.phase = "albums";
      return checkpoint();
    }

    if (state.phase === "retire") {
      const page = this.env.kinds?.items("music", state.cursor, 250);
      const deletes: string[] = [];
      for (const item of page?.items ?? []) {
        if (!item.id.startsWith("ss-")) continue;
        const cached = this.lookup<CachedItem>("item", item.id);
        if (cached?.generation === state.generation) continue;
        deletes.push(item.id);
        this.store("item", item.id, undefined);
        this.store("track", item.id, undefined);
        const parent = item.parentId || "root";
        const siblings = this.lookup<string[]>("children", parent) ?? [];
        this.store("children", parent, siblings.filter(id => id !== item.id));
        if (item.level === "album") this.env.kv.delete(`album_v2:${item.id}`);
      }
      state.cursor = page?.nextCursor || "";
      if (state.cursor) return { ...checkpoint(), deletes };
      this.flush();
      this.env.kv.delete(root + "pending");
      if (removing) {
        this.env.kv.delete(root + "active");
        this.env.secret?.set(authSecret, "", 0);
      }
      else this.put("active", state.generation);
      return { deletes, complete: true, nextCursor: removing ? "idle" : this.scope + ":" + state.stamp };
    }

    const folder = this.folders[state.folder];
    const args: Record<string, string | number> = folder === undefined ? {} : { musicFolderId: folder };
    const pageKey = `page:${state.scope}:${state.generation}`;
    let page = this.read<{ folder: number; offset: number; albums: Array<{ id: string }> }>(pageKey);
    if (!page || page.folder !== state.folder || page.offset !== state.offset) {
      if (!state.offset) {
        // getArtists is per folder and optional for servers with large indexes.
        // Album metadata still gives each record its artist if this call fails.
        let artists: RemoteArtist[] = [];
        try {
          artists = this.request("getArtists", args).artists?.index?.flatMap(letter => letter.artist ?? []) ?? [];
        } catch { /* Album artist metadata remains available. */ }
        for (const artist of artists.slice(0, 1000)) {
          if (artist.coverArt) this.store("artist-art", String(artist.id), { scope: state.scope, cover: artist.coverArt });
        }
      }
      const list = this.request("getAlbumList2", {
        type: "alphabeticalByName", size: pageSize, offset: state.offset, ...args,
      }).albumList2;
      if (!list || (list.album && !Array.isArray(list.album))) throw new Error("subsonic_album_list_unavailable");
      page = { folder: state.folder, offset: state.offset, albums: (list.album ?? []).map(album => ({ id: album.id })) };
      this.put(pageKey, page);
    }
    const summary = page.albums[state.skip];
    if (summary) {
      this.put("pending", state.generation);
      const batchKey = `batch:${state.scope}`;
      const batchID = `${state.generation}:${state.folder}:${state.offset}:${state.skip}`;
      const batch = this.read<{ id: string; items: KindItem[] }>(batchKey);
      let items = batch?.id === batchID ? batch.items : undefined;
      if (!items) {
        const album = this.request("getAlbum", { id: summary.id }).album;
        if (!album || !Array.isArray(album.song)) throw new Error("subsonic_album_unavailable");
        items = this.importAlbum(state, album);
        if (items.length > 200) this.put(batchKey, { id: batchID, items });
      }
      const start = state.emitOffset ?? 0;
      const end = start + 200;
      if (end < items.length) {
        state.emitOffset = end;
      } else {
        state.emitOffset = undefined;
        state.skip++;
      }
      return checkpoint(items.slice(start, end));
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
      this.env.kv.delete(root + `batch:${state.scope}`);
    }
    return checkpoint();
  }

  private indexExisting(generation: string, item: KindItem): void {
    if (item.id.startsWith("ss-")) return;
    if (item.level === "artist") {
      const key = titleKey(item.title);
      const previous = this.lookup<{ generation: string; id: string }>("artist", key);
      const id = previous?.generation === generation && previous.id !== item.id ? "" : item.id;
      this.store("artist", key, { generation, id });
      return;
    }
    if (item.level !== "track" || !item.parentId) return;
    const hints = item.hints ?? {};
    const artist = hints.artistName ?? item.fields?.artistName;
    const album = hints.albumTitle ?? item.fields?.albumTitle;
    if (!titleKey(artist) || !titleKey(album)) return;
    const canonical = this.readExistingAlbum(item.parentId);
    const release = canonical?.releaseMbid;
    const key = albumKey(artist, album);
    this.noteExisting(generation, key, item, false, mbid(release));
    if (mbid(release)) this.noteExisting(generation, mbid(release), item, true);
  }

  private readExistingAlbum(id: string): { releaseMbid?: string } | undefined {
    const value = this.env.kv.get(`album_v2:${id}`);
    return value === null ? undefined : JSON.parse(value).v;
  }

  private noteExisting(generation: string, key: string, item: KindItem, positionOnly = false, releaseID = ""): void {
    const record = this.lookup<MatchIndex>("match", key);
    const tracks = record?.generation === generation ? record.tracks : {};
    const releases = record?.generation === generation ? record.releases ?? {} : {};
    const group = tracks[item.parentId!] ?? {};
    const identity = trackKey(positionOnly ? "" : item.title,
      item.hints?.disc ?? item.fields?.disc, item.hints?.trackNumber ?? item.index);
    group[identity] = group[identity] && group[identity] !== item.id ? "" : item.id;
    tracks[item.parentId!] = group;
    if (releaseID) releases[item.parentId!] = releaseID;
    this.store("match", key, { generation, tracks, releases });
  }

  private match(state: ImportCursor, album: RemoteAlbum): Record<string, string> | undefined {
    const keys = album.song!.map(track => trackKey(track.title, track.discNumber, track.track));
    if (!keys.length || new Set(keys).size !== keys.length) return;
    const releaseID = mbid(album.musicBrainzId);
    const matchesFor = (index: string, identities: string[]) => {
      if (new Set(identities).size !== identities.length) return;
      const entry = this.lookup<MatchIndex>("match", index);
      if (entry?.generation !== state.generation) return;
      const matches = Object.entries(entry.tracks).filter(([id, group]) => {
        const knownRelease = entry.releases?.[id];
        return (!releaseID || !knownRelease || knownRelease === releaseID) &&
          Object.keys(group).length === identities.length && identities.every(track => !!group[track]);
      });
      if (matches.length === 1) return Object.fromEntries(keys.map((key, i) => [key, matches[0][1][identities[i]]]));
    };
    if (releaseID && album.song!.every(track => Number(track.track) > 0)) {
      const positions = album.song!.map(track => trackKey("", track.discNumber, track.track));
      const matched = matchesFor(releaseID, positions);
      if (matched) return matched;
    }
    return matchesFor(albumKey(album.artist, album.name), keys);
  }

  private importAlbum(state: ImportCursor, album: RemoteAlbum): KindItem[] {
    const artistName = album.artist?.trim();
    if (!artistName || !album.name?.trim() || !album.id) return [];
    const knownArtist = this.lookup<{ generation: string; id: string }>("artist", titleKey(artistName));
    const existingArtist = knownArtist?.generation === state.generation ? knownArtist.id : "";
    const artistID = existingArtist || "ss-artist-" + md5(this.address + ":" + (album.artistId || titleKey(artistName)));
    const albumID = "ss-album-" + md5(this.address + ":" + album.id);
    const cover = album.coverArt ? this.url("getCoverArt", { id: album.coverArt, size: 640 }) : undefined;
    const art = cover ? [{ role: "poster", url: cover }, { role: "thumb", url: cover }] : undefined;
    const fields = { artistName, albumTitle: album.name, genres: album.genre ? [album.genre] : [] };
    const potential = this.match(state, album);
    const ownTrackID = (track: RemoteTrack) => "ss-track-" + md5(this.address + ":" + track.id);
    // Replaying a page can see the identities it already cached before Ether
    // committed the upserts. Emit the same items again in that case.
    const matched = potential && !album.song!.every(track =>
      potential[trackKey(track.title, track.discNumber, track.track)] === ownTrackID(track)) ? potential : undefined;
    const artistArt = album.artistId ? this.lookup<{ scope: string; cover: string }>("artist-art", album.artistId) : undefined;
    const artistCover = artistArt?.scope === state.scope ? artistArt.cover : undefined;
    const artistItem: KindItem = { id: artistID, level: "artist", title: artistName, art: artistCover
      ? [{ role: "poster", url: this.url("getCoverArt", { id: artistCover, size: 640 }) }] : undefined };
    const items: KindItem[] = matched ? [] : [
      ...(existingArtist ? [] : [artistItem]),
      { id: albumID, parentId: artistID, level: "album", title: album.name, year: album.year,
        childCount: album.song!.length, leafCount: album.song!.length, art, fields,
        hints: { artistName, albumTitle: album.name, releaseMbid: mbid(album.musicBrainzId), trackCount: album.song!.length } },
    ];
    for (const [index, track] of album.song!.entries()) {
      if (!track.id || !track.title?.trim()) continue;
      const disc = track.discNumber || 1;
      const trackNumber = track.track || index + 1;
      const id = matched?.[trackKey(track.title, track.discNumber, track.track)] ||
        ownTrackID(track);
      // Pick one copy deterministically if the same album exists in multiple folders.
      const previous = this.lookup<TrackCopy>("track", id);
      if (previous?.generation !== state.generation || previous.remoteID >= track.id) {
        const { suffix, contentType, duration, size } = track;
        this.store("track", id, { scope: state.scope, generation: state.generation, remoteID: track.id,
          track: { suffix, contentType, duration, size } });
      }
      const isrc = Array.isArray(track.isrc)
        ? track.isrc.map(code => String(code).toUpperCase().replace(/-/g, "")).find(code => /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(code))
        : undefined;
      if (!matched) items.push({
        id, recording: isrc ? "isrc:" + isrc : undefined, level: "track", parentId: albumID, index: index + 1, title: track.title,
        year: album.year, playable: true, art, fields: { ...fields, artistName: track.artist || artistName, duration: track.duration, disc, isrc },
        hints: { ...fields, albumId: albumID, durationSec: track.duration, trackNumber, disc, trackCount: album.song!.length },
      });
    }
    if (!matched) {
      const tracks = items.filter(item => item.level === "track");
      const releaseID = mbid(album.musicBrainzId);
      for (const track of tracks) {
        this.noteExisting(state.generation, albumKey(artistName, album.name), track, false, releaseID);
        if (releaseID) this.noteExisting(state.generation, releaseID, track, true);
      }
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
          explicit: false, artistName: item.fields?.artistName, isrc: item.fields?.isrc,
        })),
      };
      this.env.kv.put(`album_v2:${albumID}`, JSON.stringify({ v: canonical, exp: this.env.now() + 365 * 86400_000 }));
    }
    for (const item of items) {
      const cached = this.lookup<CachedItem>("item", item.id);
      this.store("item", item.id, { scope: state.scope, generation: state.generation, item });
      if (!cached || cached.item.parentId !== item.parentId) {
        if (cached) {
          const oldParent = cached.item.parentId || "root";
          const oldSiblings = this.lookup<string[]>("children", oldParent) ?? [];
          this.store("children", oldParent, oldSiblings.filter(id => id !== item.id));
        }
        const parent = item.parentId || "root";
        const siblings = this.lookup<string[]>("children", parent) ?? [];
        if (!siblings.includes(item.id)) this.store("children", parent, [...siblings, item.id]);
      }
    }
    return items;
  }

  item(id: string): KindItem | undefined {
    if (!this.configured || !id.startsWith("ss-")) return;
    const entry = this.lookup<CachedItem>("item", id);
    if (entry?.scope !== this.scope) return;
    this.activeGeneration ??= this.read<string>("active") ?? "";
    this.pendingGeneration ??= this.read<string>("pending") ?? "";
    if (entry.generation === this.activeGeneration || entry.generation === this.pendingGeneration) return entry.item;
  }

  hasChildren(parent: string): boolean {
    return this.configured && !!this.lookup<string[]>("children", parent || "root")?.length;
  }

  browse(parent: string, cursor: string, limit: number): KindPage {
    if (!this.configured) return { items: [] };
    const entries = this.lookup<string[]>("children", parent || "root") ?? [];
    const offset = Math.max(0, Number(cursor) || 0);
    const size = Math.max(1, Math.min(200, limit || 200));
    return {
      items: entries.slice(offset, offset + size).flatMap(id => {
        const item = this.item(id);
        return item ? [item] : [];
      }),
      nextCursor: offset + size < entries.length ? String(offset + size) : undefined,
    };
  }

  resolve(item: KindItem, quality: QualityPreference, stream = false): PlayableSource | undefined {
    if (!this.configured || item.level !== "track") return;
    const copy = this.lookup<TrackCopy>("track", item.id);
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
