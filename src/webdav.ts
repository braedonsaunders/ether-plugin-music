import { SCENE_NAME, WebDAVIndex, type MusicSection } from "./webdav-index.ts";
import { KVCache } from "./kv.ts";
import { md5 } from "./md5.ts";
import { normalizeText } from "./normalize.ts";
import type {
  CanonicalAlbum,
  HostEnv,
  HttpFetchRequest,
  PlayableSource,
  ReleaseFile,
} from "./types.ts";

const SOURCE_ID = "scene-ftp";
const SHARE_ADDRESS = "https://scene-ftp.com/webdav/";
const SEARCH_FEED = "https://scene-ftp.com/api/rss/uploads";
const FOLDER_TTL_MS = 60 * 60 * 1000;
const SEARCH_TTL_MS = 10 * 60 * 1000;
const SEARCH_LIMIT = 24;
const FEED_RETRY_MS = 1_000;
const FEED_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];

interface FeedBackoff {
  // Stage -1 schedules the immediate retry in Ether's next resolve slice.
  stage: number;
  retryAt: number;
}
const REQUEST_BUDGET_MS = 1800;

interface Folder {
  path: string;
  title: string;
}

interface AudioFile extends ReleaseFile {
  url: string;
}

function decodeXML(value: string): string {
  const text = value.trim();
  if (text.startsWith("<![CDATA[") && text.endsWith("]]>"))
    return text.slice(9, -3).trim();
  const entities: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
  };
  return text.replace(
    /&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
    (entity, name: string) => {
      if (!name.startsWith("#")) return entities[name] ?? entity;
      const code =
        name[1].toLowerCase() === "x"
          ? parseInt(name.slice(2), 16)
          : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    },
  );
}

function elements(xml: string, name: string): string[] {
  const tag = "(?:[\\w.-]+:)?" + name;
  return Array.from(
    xml.matchAll(
      new RegExp(
        "<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + "\\s*>",
        "gi",
      ),
    ),
    (match) => match[1],
  );
}

function value(xml: string, name: string): string {
  return decodeXML(elements(xml, name)[0] ?? "");
}

// Hosted JavaScript has no browser URL API. Only accept HTTPS addresses with
// explicit hosts and paths. Keep the wire spelling separate from validation.
function address(raw: string) {
  const parts =
    /^(https:\/\/[a-z\d.-]+(?::\d{1,5})?)(\/[^?#\s]*)?(\?[^#\s]*)?$/i.exec(
      raw.trim(),
    );
  if (!parts) return null;
  const wirePath = parts[2] || "/";
  const path = safePath(wirePath);
  return path === null
    ? null
    : { origin: parts[1].toLowerCase(), path, wirePath, query: parts[3] || "" };
}

function safePath(path: string): string | null {
  if (!path.startsWith("/")) return null;
  try {
    const parts = path.split("/").map((part) => decodeURIComponent(part));
    if (
      parts.some(
        (part) =>
          part === "." || part === ".." || /[/\\\x00-\x1f\x7f]/.test(part),
      )
    )
      return null;
    return parts.map(encodeURIComponent).join("/");
  } catch {
    return null;
  }
}

function basicAuth(user: string, password: string): string {
  const bytes = new TextEncoder().encode(user + ":" + password);
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let result = "Basic ";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    result += alphabet[a >> 2] + alphabet[((a & 3) << 4) | (b >> 4)];
    result += i + 1 < bytes.length ? alphabet[((b & 15) << 2) | (c >> 6)] : "=";
    result += i + 2 < bytes.length ? alphabet[c & 63] : "=";
  }
  return result;
}

export class WebDAVSource {
  static readonly id = SOURCE_ID;
  static readonly duplicateId = SOURCE_ID + "-ftp";
  private readonly share;
  private readonly feed;
  private readonly username;
  private readonly connections;
  private readonly scope;
  private readonly enabled;
  private readonly index;
  private deadline = 0;
  feedLookupBackoff?: FeedBackoff;
  missingFolderUntil?: number;

  private get feedBackoffKey(): string {
    return this.scope + ":feed-backoff";
  }

  feedStatus(): { message: string; retryAt: number } | undefined {
    if (!this.enabled || !this.username) return;
    const state = this.cache.getStale<FeedBackoff>(this.feedBackoffKey);
    if (!state) return;
    const retryAt = Math.max(state.retryAt, this.env.now());
    const time = new Date(retryAt);
    const hour = String(time.getHours()).padStart(2, "0");
    const minute = String(time.getMinutes()).padStart(2, "0");
    return {
      message: `Scene-FTP search unavailable (the site answered 503), retrying at ${hour}:${minute}`,
      retryAt,
    };
  }
  private authorization = "";

  constructor(
    private readonly env: HostEnv,
    private readonly cache: KVCache,
    settings: Record<string, unknown>,
  ) {
    this.enabled = settings["integration.scene-ftp.enabled"] !== false;
    this.share = address(SHARE_ADDRESS);
    this.feed = address(SEARCH_FEED);
    this.username = String(settings.webdavUsername || "").trim();
    const connections = Number(settings.webdavConnections ?? 2);
    this.connections =
      Number.isInteger(connections) && connections >= 1 && connections <= 2
        ? connections
        : 2;
    this.scope =
      "dav_v1:" + md5(JSON.stringify([this.share, this.feed, this.username]));
    this.index = new WebDAVIndex(env, this.scope);
  }

  start(budgetMs?: number): boolean {
    this.feedLookupBackoff = undefined;
    this.missingFolderUntil = undefined;
    if (
      !this.enabled ||
      !this.share ||
      this.share.query ||
      !this.feed ||
      this.feed.origin !== this.share.origin ||
      !this.username ||
      this.username.includes(":") ||
      this.cache.get(this.scope + ":pause")
    )
      return false;
    try {
      const password = this.env.secret?.get("webdavPassword");
      if (!password) return false;
      this.authorization = basicAuth(this.username, password);
      // Reserve time for the resolver's ordinary sources when the share misses.
      this.deadline =
        this.env.now() + Math.min(REQUEST_BUDGET_MS, (budgetMs ?? 5000) - 3000);
      return this.deadline > this.env.now();
    } catch {
      return false;
    }
  }

  connectionStatus(): number | undefined {
    if (!this.enabled || !this.username) return;
    return this.cache.get<number>(this.scope + ":listing-status") ?? undefined;
  }

  indexedFolders(album: CanonicalAlbum): Folder[] {
    return this.index
      .lookup(album)
      .map(({ section, title }) => this.musicFolder(section, title));
  }

  private musicFolder(section: MusicSection, title: string): Folder {
    return {
      title,
      path:
        this.share!.path +
        "media/MUSIC/" +
        section +
        "/" +
        encodeURIComponent(title) +
        "/",
    };
  }

  noteRefusedPlayback(): void {
    this.pause(
      "Scene-FTP could not open the track. Check its sign-in, download allowance, and connection limit.",
      30_000,
    );
  }

  private pause(reason: string, ttlMs: number): void {
    const key = this.scope + ":pause";
    if (this.cache.get(key)) return;
    this.cache.set(key, true, ttlMs);
    this.env.log("info", reason);
  }

  private request(req: HttpFetchRequest) {
    const remaining = this.deadline - this.env.now();
    if (remaining < 100) return;
    try {
      return this.env.http.fetch({
        ...req,
        headers: { ...req.headers, Authorization: this.authorization },
        timeoutMs: Math.min(900, remaining),
      });
    } catch {
      // The host logs denied permissions. Error messages can contain private addresses.
      return;
    }
  }

  private noteAccessFailure(status: number): void {
    if ([402, 403, 429].includes(status)) {
      this.pause(
        "Scene-FTP refused access. Check its download allowance and connection limit.",
        SEARCH_TTL_MS,
      );
    } else if (status === 401) {
      this.pause(
        "Scene-FTP refused the sign-in. Check the username and password.",
        30_000,
      );
    }
  }

  folders(album: CanonicalAlbum): Folder[] {
    if (!this.feed || !this.share) return [];
    const key = this.scope + ":search:v2:" + album.id;
    const cached = this.cache.get<Folder[]>(key);
    if (cached) return cached;

    const backoff = this.cache.getStale<FeedBackoff>(this.feedBackoffKey);
    if (backoff && backoff.retryAt > this.env.now()) {
      this.feedLookupBackoff = backoff;
      return [];
    }
    const terms = [album.artistName, album.title]
      .map((part) => normalizeText(part) || part.trim())
      .filter(Boolean)
      .join(" ");
    if (!terms) return [];
    const query =
      "?limit=" + SEARCH_LIMIT + "&filter=" + encodeURIComponent(terms);
    if (this.deadline - this.env.now() < 100) return [];
    const response = this.request({ url: this.feed.origin + this.feed.path + query });
    const xml = response?.body;
    if (response?.status !== 200 || !xml || !/<(?:[\w.-]+:)?rss\b/i.test(xml)) {
      if (response) this.noteAccessFailure(response.status);
      if (response?.status === 503 || backoff) {
        const stage = backoff
          ? Math.min(backoff.stage + 1, FEED_BACKOFF_MS.length - 1)
          : -1;
        const delay = stage < 0 ? FEED_RETRY_MS : FEED_BACKOFF_MS[stage];
        const state = { stage, retryAt: this.env.now() + delay };
        this.cache.set(this.feedBackoffKey, state, delay);
        this.feedLookupBackoff = state;
      }
      return [];
    }
    if (backoff) this.cache.delete(this.feedBackoffKey);

    const folders = new Map<string, Folder>();
    for (const item of elements(xml, "item").slice(0, SEARCH_LIMIT)) {
      const link = value(item, "link") || value(item, "guid");
      for (const path of [this.feedFolderPath(link), this.feedFolderPath(value(item, "path"))]) {
        if (!path) continue;
        const canonical = safePath(path)!;
        const title = this.releaseFolderTitle(path);
        if (!title || folders.has(canonical)) continue;
        folders.set(canonical, { path, title });
      }
    }
    const result = [...folders.values()];
    this.cache.set(key, result, SEARCH_TTL_MS);
    return result;
  }

  private feedFolderPath(raw: string): string | undefined {
    const root = this.share!.path;
    const parsed = address(raw);
    if (parsed && parsed.origin !== this.share!.origin) return;
    const query = parsed?.query || (raw.startsWith("?") ? raw : "");
    const uiPath = /[?&]path=([^&]+)/.exec(query)?.[1];
    let path = parsed?.wirePath ?? raw;
    if (uiPath) {
      try {
        // Only the web UI's form query treats a plus sign as a space.
        path = decodeURIComponent(uiPath.replace(/\+/g, " "));
        path = path.split("/").map(encodeURIComponent).join("/");
      } catch {
        return;
      }
    } else if (query || /[?#]/.test(path)) {
      return;
    }
    const canonical = safePath(path);
    if (!canonical) return;
    const wirePath = /\s/.test(path) ? canonical : path;
    return (canonical.startsWith(root) ? wirePath : root + wirePath.slice(1))
      .replace(/\/?$/, "/");
  }

  private releaseFolderTitle(path: string): string | undefined {
    const canonical = safePath(path);
    if (!canonical?.startsWith(this.share!.path) || !canonical.endsWith("/")) return;
    const title = decodeURIComponent(canonical.slice(0, -1).split("/").pop() || "");
    return SCENE_NAME.test(title) ? title : undefined;
  }

  searchBudgetMs(): number {
    if (this.cache.get(this.scope + ":pause")) return 0;
    return Math.max(0, Math.min(650, this.deadline - this.env.now() - 400));
  }

  // Scene-FTP's music view flattens monthly folders and spells underscores as spaces.
  // Probe exact release paths from search results without listing either music section.
  foldersFromReleaseNames(titles: string[]): Folder[] {
    if (!this.share) return [];
    const folders = new Map<string, Folder>();
    for (const title of titles) {
      if (!SCENE_NAME.test(title) || /[/\\\x00-\x1f\x7f]/.test(title)) continue;
      const name = title.replace(/_/g, " ").trim();
      const section = /(?:^|[- ])FLAC(?:[- ]|$)/i.test(name)
        ? "LOSSLESS"
        : "MP3";
      const folder = this.musicFolder(section, name);
      folders.set(folder.path, folder);
    }
    return [...folders.values()];
  }

  files(folder: Folder): AudioFile[] {
    if (!this.share || !this.releaseFolderTitle(folder.path) || /[?#\s]/.test(folder.path)) return [];
    const canonicalFolder = safePath(folder.path)!;
    const key = this.scope + ":folder:v2:" + md5(canonicalFolder);
    const cached = this.cache.get<{ files: AudioFile[]; missingUntil?: number }>(key);
    if (cached) {
      if (cached.missingUntil) this.noteMissingFolder(cached.missingUntil);
      return cached.files;
    }
    const response = this.request({
      method: "PROPFIND",
      url: this.share.origin + folder.path,
      headers: {
        Depth: "1",
        "Content-Type": "application/xml; charset=utf-8",
      },
      body: '<propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/></prop></propfind>',
    });
    if (!response) return [];
    if (response.status === 404) {
      const missingUntil = this.env.now() + SEARCH_TTL_MS;
      this.noteMissingFolder(missingUntil);
      this.cache.set(key, { missingUntil, files: [] }, SEARCH_TTL_MS);
      return [];
    }
    if (![200, 207].includes(response.status)) {
      this.noteAccessFailure(response.status);
      return [];
    }
    if (!/<(?:[\w.-]+:)?multistatus\b/i.test(response.body)) return [];

    const files: AudioFile[] = [];
    const seen = new Set<string>();
    for (const entry of elements(response.body, "response")) {
      const href = value(entry, "href");
      if (!href || /[\s#]/.test(href)) continue;
      const absolute = /^https:\/\//i.test(href);
      if (!absolute && /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) continue;
      const url = absolute ? href : this.share.origin + (href.startsWith("/") ? href : folder.path + href);
      const parsed = address(url);
      if (parsed?.origin !== this.share.origin || !parsed.path.startsWith(canonicalFolder)) continue;
      const relative = parsed.path.slice(canonicalFolder.length);
      if (relative.includes("/") || !/\.(flac|mp3)$/i.test(relative) || seen.has(relative)) continue;
      const propstats = elements(entry, "propstat");
      const properties = propstats.find((part) => /\s200(?:\s|$)/.test(value(part, "status")));
      if ((propstats.length && !properties) || /<(?:[\w.-]+:)?collection\b/i.test(properties ?? entry)) continue;
      const size = Number(value(properties ?? entry, "getcontentlength"));
      if (!Number.isSafeInteger(size) || size <= 0) continue;
      seen.add(relative);
      files.push({
        index: files.length,
        path: decodeURIComponent(relative),
        size,
        url,
      });
    }
    this.cache.set(key, { files }, FOLDER_TTL_MS);
    this.cache.set(this.scope + ":listing-status", response.status, FOLDER_TTL_MS);
    return files;
  }

  private noteMissingFolder(until: number): void {
    this.missingFolderUntil = Math.min(this.missingFolderUntil ?? until, until);
  }

  source(
    file: AudioFile,
    durationSec: number,
    duplicate: boolean,
  ): PlayableSource {
    return {
      id: duplicate ? WebDAVSource.duplicateId : SOURCE_ID,
      label: "Scene-FTP",
      pattern: "range",
      mime: /\.flac$/i.test(file.path) ? "audio/flac" : "audio/mpeg",
      url: file.url,
      httpBasicAuth: {
        addressSetting: "webdavAddress",
        usernameSetting: "webdavUsername",
        passwordSecret: "webdavPassword",
      },
      size: file.size,
      durationSec: durationSec || undefined,
      connections: this.connections,
    };
  }
}
