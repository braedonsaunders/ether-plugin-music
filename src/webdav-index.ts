import { DAY_MS, isQuotaError, KVCache } from "./kv.ts";
import { coreReleaseTitle, isVariousArtists } from "./normalize.ts";
import type { CanonicalAlbum, HostEnv } from "./types.ts";

export const SCENE_NAME = /[-_]\d{4}[-_][\w.]+(?:-FTP)?$/iu;
export const MUSIC_SECTIONS = ["LOSSLESS", "MP3"] as const;
export type MusicSection = (typeof MUSIC_SECTIONS)[number];
const READ_BYTES = 512 * 1024;
const MAX_BYTES = 512 * 1024 * 1024;
const FLUSH_CHARS = 2 * 1024 * 1024;
const SHARD_COUNT = 256;
const CLAIM_TTL_MS = 15_000;
const KEY = "scene-ftp:index:v3:";
const LIBRARY_KEY = "pk-ether-music-music";
const BASE64 =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_CODES = new Uint8Array(128);
for (let i = 0; i < BASE64.length; i++) BASE64_CODES[BASE64.charCodeAt(i)] = i;

// The hosted cache API returns binary bodies in a base64 envelope.
function decodeChunk(body: string, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0, j = 0; i < body.length && j < size; i += 4) {
    const a = BASE64_CODES[body.charCodeAt(i)];
    const b = BASE64_CODES[body.charCodeAt(i + 1)];
    const c = BASE64_CODES[body.charCodeAt(i + 2)];
    const d = BASE64_CODES[body.charCodeAt(i + 3)];
    bytes[j++] = (a << 2) | (b >> 4);
    if (j < size) bytes[j++] = (b << 4) | (c >> 2);
    if (j < size) bytes[j++] = (c << 6) | d;
  }
  return bytes;
}

const FORMAT_SUFFIX =
  /(?:[-_ ](?:\d{2}BIT|WEB|FLAC|MP3|320KBPS|320|V0|CD|CDM|CDS|VINYL|RETAIL|EP|SINGLE))+$/i;

function foldName(name: string): string {
  return name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/&|\+/g, "and")
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function indexedName(title: string): string {
  const stem = title.replace(SCENE_NAME, "").replace(FORMAT_SUFFIX, "");
  return foldName(stem.replace(/[-_ ]\([^)]{1,40}\)$/, ""));
}

function shardFor(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++)
    hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  return (hash >>> 0) % SHARD_COUNT;
}

interface Shard {
  blob: string;
  size: number;
}

interface Snapshot {
  scope: string;
  shards: Record<number, Shard>;
}

export class WebDAVIndex {
  constructor(
    private readonly env: HostEnv,
    private readonly cache: KVCache,
    private readonly scope: string,
  ) {}

  get supported(): boolean {
    return Boolean(this.env.cache && this.env.http.fetchToCache);
  }

  request(retry = false): void {
    if (!this.supported) return;
    const missingSection =
      retry &&
      MUSIC_SECTIONS.some(
        (section) => this.snapshot(section)?.scope !== this.scope,
      );
    if (
      (!this.needsAttempt() && !missingSection) ||
      this.env.kv.get(this.key("requested"))
    )
      return;
    // The scheduler checks demand. Play never awaits the indexing job, and
    // there is no listing request until somebody actually asks for a track.
    try {
      if (missingSection) this.put(this.key("retry"), this.scope);
      this.env.kv.put(this.key("requested"), this.scope);
    } catch {
      // The ordinary audio sources can still answer this play.
    }
  }

  requested(): boolean {
    return (
      this.supported &&
      this.needsAttempt() &&
      this.env.kv.get(this.key("requested")) === this.scope
    );
  }

  private needsAttempt(): boolean {
    const lastAttempt = this.env.kv.get(this.key("attempt"));
    return (
      !lastAttempt ||
      this.env.now() - Number(lastAttempt) >= DAY_MS ||
      this.env.kv.get(this.key("retry")) === this.scope
    );
  }

  private claims(): Array<{ key: string; ticket: number }> {
    const now = this.env.now();
    const claims: Array<{ key: string; ticket: number }> = [];
    for (const key of this.env.kv.list(this.key("claim:"))) {
      const raw = this.env.kv.get(key);
      if (!raw) continue;
      const [expires, ticket] = raw.split(":").map(Number);
      if (expires > now) claims.push({ key, ticket });
    }
    return claims;
  }

  private claimAttempt(): boolean {
    if (!this.needsAttempt()) return false;
    const key = this.key(
      "claim:" + this.env.now() + ":" + Math.random().toString(36).slice(2),
    );
    const expires = this.env.now() + CLAIM_TTL_MS;
    // KV has no compare-and-swap. A contender announces itself before
    // assigning a ticket. Another contender yields while it is choosing
    // (ticket 0) or when that contender has an earlier ticket.
    this.put(key, expires + ":0");
    try {
      const ticket =
        1 + Math.max(0, ...this.claims().map((claim) => claim.ticket));
      this.put(key, expires + ":" + ticket);
      const claims = this.claims();
      if (
        claims.some(
          (claim) =>
            claim.key !== key &&
            (claim.ticket === 0 ||
              claim.ticket < ticket ||
              (claim.ticket === ticket && claim.key < key)),
        )
      )
        return false;
      if (this.env.now() >= expires || !this.needsAttempt()) return false;
      this.put(this.key("attempt"), String(this.env.now()));
      if (this.env.kv.get(this.key("retry")) === this.scope)
        this.env.kv.delete(this.key("retry"));
      return true;
    } finally {
      this.env.kv.delete(key);
    }
  }

  private key(suffix: string): string {
    return KEY + suffix;
  }

  lookup(
    album: CanonicalAlbum,
  ): Array<{ section: MusicSection; title: string }> {
    const artists = isVariousArtists(album.artistName)
      ? ["VA", "Various Artists"]
      : [album.artistName];
    const titles = [album.title, coreReleaseTitle(album.title)];
    const keys = new Set(
      artists.flatMap((artist) =>
        titles.map((title) =>
          foldName(artist + " " + title.replace(FORMAT_SUFFIX, "")),
        ),
      ),
    );
    const shards = new Set([...keys].filter(Boolean).map(shardFor));
    const folders: Array<{ section: MusicSection; title: string }> = [];
    for (const section of MUSIC_SECTIONS) {
      const snapshot = this.snapshot(section);
      if (snapshot?.scope !== this.scope) continue;
      for (const shard of shards) {
        const file = snapshot.shards[shard];
        if (!file) continue;
        let names: string;
        try {
          names = this.readShard(file);
        } catch {
          // The media cache can evict a shard. Fall through to other search paths.
          continue;
        }
        let previous = "";
        for (const row of names.split("\n")) {
          if (!row) continue;
          const title =
            previous.slice(0, row.charCodeAt(0) - 32) + row.slice(1);
          previous = title;
          if (keys.has(indexedName(title))) folders.push({ section, title });
        }
      }
    }
    return folders;
  }

  build(
    rootURL: string,
    authorization: string,
    readName: (href: string, section: MusicSection) => string | null,
  ): number | undefined {
    if (
      !this.env.cache ||
      !this.env.http.fetchToCache ||
      this.env.kv.get(this.key("requested")) !== this.scope ||
      !this.claimAttempt()
    )
      return;
    this.env.kv.delete(this.key("requested"));
    let completed = 0;
    for (const section of MUSIC_SECTIONS) {
      let blob: string | undefined;
      let stage = "read the listing";
      try {
        // Directory GET with Depth: 1 returns the same DAV listing. The host
        // streams this to disk; the guest only reads small, fixed-size slices.
        const result = this.env.http.fetchToCache({
          url: rootURL + "media/MUSIC/" + section + "/",
          headers: { Authorization: authorization, Depth: "1" },
          libraryKey: LIBRARY_KEY,
          name: "scene-ftp-index-" + section.toLowerCase() + ".xml",
          timeoutMs: 30_000,
        });
        blob = result.blob;
        if (
          result.status !== 207 ||
          result.size <= 0 ||
          result.size > MAX_BYTES
        ) {
          throw new Error("Unexpected WebDAV listing");
        }
        stage = "save the index";
        this.indexSection(section, blob, result.size, readName);
        completed++;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        const status = /\bHTTP (\d{3})\b/.exec(message)?.[1];
        const reason =
          status === "401"
            ? "Check the username and password."
            : status && ["402", "403", "429"].includes(status)
              ? "Check the download allowance and connection limit."
              : isQuotaError(error)
                ? "Ether is out of space for the music list."
                : /timeout|deadline/i.test(message)
                  ? "The request took too long."
                  : "The request failed.";
        this.env.log(
          "info",
          "Scene-FTP could not " +
            stage +
            " for " +
            (section === "LOSSLESS" ? "lossless" : "MP3") +
            " music. " +
            reason,
        );
      } finally {
        if (blob) {
          try {
            this.env.cache.delete(blob);
          } catch {
            /* The library cache can evict it later. */
          }
        }
      }
    }
    return completed;
  }

  private indexSection(
    section: MusicSection,
    blob: string,
    size: number,
    readName: (href: string, section: MusicSection) => string | null,
  ): void {
    const cache = this.env.cache!;
    const previousSnapshot = this.snapshot(section);
    const next: Snapshot = { scope: this.scope, shards: {} };
    const nonce =
      this.env.now().toString(36) +
      "-" +
      Math.random().toString(36).slice(2, 8);
    let revision = 0;
    const shards = new Map<number, string[]>();
    const previousTitles = new Map<number, string>();
    let pendingChars = 0;
    let count = 0;
    const flush = () => {
      for (const [shard, titles] of shards) {
        const previous = next.shards[shard];
        const names =
          (previous ? this.readShard(previous) : "") + titles.join("\n") + "\n";
        const name = "scene-ftp-" + nonce + "-" + shard + "-" + revision;
        const file = cache.put(LIBRARY_KEY, name, names);
        next.shards[shard] = {
          blob: file.blob,
          size: new TextEncoder().encode(names).length,
        };
        if (previous && previous.blob !== file.blob)
          this.deleteBlob(previous.blob);
      }
      revision++;
      shards.clear();
      pendingChars = 0;
    };
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const href = /<(?:[\w.-]+:)?href>([^<]*)<\/(?:[\w.-]+:)?href\s*>/gi;
    let tail = "";
    try {
      for (let offset = 0; offset < size;) {
        const length = Math.min(READ_BYTES, size - offset);
        const chunk = cache.read(blob, { offset, length });
        if (chunk.size !== length) throw new Error("Incomplete WebDAV listing");
        offset += chunk.size;
        const xml =
          tail +
          decoder.decode(decodeChunk(chunk.bodyBase64, chunk.size), {
            stream: offset < size,
          });
        href.lastIndex = 0;
        let match: RegExpExecArray | null;
        let consumed = 0;
        while ((match = href.exec(xml))) {
          consumed = href.lastIndex;
          const title = readName(match[1], section);
          if (
            !title ||
            !SCENE_NAME.test(title) ||
            /[\x00-\x1f\x7f]/.test(title)
          )
            continue;
          const key = indexedName(title);
          if (!key) continue;
          const shard = shardFor(key);
          // Adjacent versions of a release share most of their spelling.
          const previous = previousTitles.get(shard) ?? "";
          let shared = 0;
          const limit = Math.min(title.length, previous.length, 90);
          while (shared < limit && title[shared] === previous[shared]) shared++;
          // Keep surrogate pairs intact when storing a suffix as UTF-8.
          if (shared > 0 && /[\uD800-\uDBFF]/.test(title[shared - 1])) shared--;
          const row = String.fromCharCode(32 + shared) + title.slice(shared);
          previousTitles.set(shard, title);
          const titles = shards.get(shard);
          if (titles) titles.push(row);
          else shards.set(shard, [row]);
          count++;
          pendingChars += row.length + 1;
          if (pendingChars >= FLUSH_CHARS) flush();
        }
        tail = xml.slice(Math.max(consumed, xml.length - 8192));
      }
      if (!count || !/<\/(?:[\w.-]+:)?multistatus\s*>\s*$/i.test(tail)) {
        throw new Error("Incomplete WebDAV listing");
      }
      flush();
      this.put(this.key(section + ":snapshot"), JSON.stringify(next));
      if (previousSnapshot) {
        const retained = new Set(
          Object.values(next.shards).map((file) => file.blob),
        );
        for (const file of Object.values(previousSnapshot.shards)) {
          if (!retained.has(file.blob)) this.deleteBlob(file.blob);
        }
      }
      this.env.log(
        "info",
        "Scene-FTP indexed " + count + " releases in " + section + ".",
      );
    } catch (error) {
      for (const file of Object.values(next.shards)) this.deleteBlob(file.blob);
      throw error;
    }
  }

  private snapshot(section: MusicSection): Snapshot | undefined {
    const raw = this.env.kv.get(this.key(section + ":snapshot"));
    return raw ? (JSON.parse(raw) as Snapshot) : undefined;
  }

  private readShard(file: Shard): string {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let names = "";
    for (let offset = 0; offset < file.size;) {
      const length = Math.min(READ_BYTES, file.size - offset);
      const chunk = this.env.cache!.read(file.blob, { offset, length });
      if (chunk.size !== length)
        throw new Error("Incomplete Scene-FTP index shard");
      offset += length;
      names += decoder.decode(decodeChunk(chunk.bodyBase64, chunk.size), {
        stream: offset < file.size,
      });
    }
    return names;
  }

  private deleteBlob(blob: string): void {
    try {
      this.env.cache!.delete(blob);
    } catch {
      /* The library cache can evict it later. */
    }
  }

  private put(key: string, value: string): void {
    for (let attempt = 0; ; attempt++) {
      try {
        this.env.kv.put(key, value);
        return;
      } catch (error) {
        if (
          !isQuotaError(error) ||
          attempt >= 4 ||
          !this.cache.evictForSpace(24, key)
        )
          throw error;
      }
    }
  }
}
