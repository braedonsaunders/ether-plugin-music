import { coreReleaseTitle, isVariousArtists } from "./normalize.ts";
import type { CanonicalAlbum, HostEnv } from "./types.ts";

export const SCENE_NAME = /[-_]\d{4}[-_][\w.]+(?:-FTP)?$/iu;
export const MUSIC_SECTIONS = ["LOSSLESS", "MP3"] as const;
export type MusicSection = (typeof MUSIC_SECTIONS)[number];
const READ_BYTES = 512 * 1024;
const SHARD_COUNT = 256;
const KEY = "scene-ftp:index:v3:";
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
    private readonly scope: string,
  ) {}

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
}
