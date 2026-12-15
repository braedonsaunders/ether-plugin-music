import { KVCache } from "./kv.ts";
import { md5 } from "./md5.ts";
import { coreReleaseTitle, indexerQueryText, normalizeText } from "./normalize.ts";
import type {
  CanonicalAlbum,
  HostEnv,
  HttpFetchRequest,
  HttpFetchResponse,
  PlayableSource,
  ReleaseFile,
} from "./types.ts";

const SOURCE_ID = "scene-ftp";
const SCENE_NAME = /[-_]\d{4}[-_][\w.]+(?:-FTP)?$/iu;
type MusicSection = "LOSSLESS" | "MP3";
const SHARE_ADDRESS = "https://scene-ftp.com/webdav/";
const SEARCH_ADDRESS = "https://scene-ftp.com/api/search";
const SESSION_SECRET = "webdavSearchSession";
const LOGIN_INTERVAL_MS = 30_000;
const LOGIN_BACKOFF_MS = [300_000, 1_800_000, 7_200_000];
const SESSION_TTL_SEC = 86_400;
const LEGACY_FEED_ADDRESS = "https://scene-ftp.com/api/rss/uploads";
const SEARCH_SCOPE = "/media/MUSIC";
const FOLDER_TTL_MS = 60 * 60 * 1000;
const SEARCH_TTL_MS = 10 * 60 * 1000;
const EMPTY_SEARCH_TTL_MS = 120_000;
const SEARCH_LIMIT = 10;
const LEGACY_FOLDER_READ_LIMIT = 32;
const FEED_RETRY_MS = 1_000;
const FEED_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];

interface FeedBackoff {
  // Stage -1 schedules the immediate retry in Ether's next resolve slice.
  stage: number;
  retryAt: number;
  status?: number;
}
const REQUEST_BUDGET_MS = 1800;

interface SearchSession {
  scope: string;
  cookie: string;
}

interface SearchRow {
  n: string;
  t?: string;
}

interface SignInStatus {
  loginStatus?: number;
  sessionStatus?: number;
  cookiePresent: boolean;
  confirmed: boolean;
}

interface SearchResult {
  response?: HttpFetchResponse;
  rows?: SearchRow[];
  resultCount?: number;
  deferred?: boolean;
  authBackoff?: FeedBackoff;
}

function httpStatus(status?: number): string {
  return status ? `HTTP ${status}` : "no response";
}

function signInReason(status?: number): string {
  return status ? `Scene-FTP sign-in failed (HTTP ${status})` : "Scene-FTP sign-in failed";
}

function albumSearchTerms(album: CanonicalAlbum): string {
  const artist = indexerQueryText(album.artistName).toLowerCase().split(" ");
  const title = indexerQueryText(coreReleaseTitle(album.title)).toLowerCase().split(" ");
  const romanEdition = /^(?=[mdclxvi]{4,}$)m{0,4}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/;
  const meaningful = title.filter((word) => !/^(?:a|an|at|of|the|live|mix|remix|remaster(?:ed)?|(?:19|20)\d{2})$/.test(word) &&
    !romanEdition.test(word));
  return [...new Set([...artist, ...meaningful])].filter(Boolean).join(" ") || album.title.trim();
}

function sessionCookies(headers: HttpFetchResponse["headers"], now: number) {
  const setCookie = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === "set-cookie")?.[1];
  if (!setCookie) return;
  // Commas in Expires are not cookie separators. Ether exposes the first
  // Set-Cookie header, which can also contain proxy-combined cookie values.
  const lines = setCookie.split(/,\s*(?=[!#$%&'*+.^_`|~\w-]+=)/);
  const cookies: string[] = [];
  let ttlSec = SESSION_TTL_SEC;
  for (const line of lines) {
    const [pair, ...attributes] = line.split(";").map((part) => part.trim());
    if (!/^[!#$%&'*+.^_`|~\w-]+=[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/.test(pair)) continue;
    const path = attributes.find((part) => /^path=/i.test(part))?.slice(5) ?? "/api/auth";
    if (!["/api/auth/session", "/api/search"].every(
      (route) => route === path || route.startsWith(path.endsWith("/") ? path : path + "/"),
    )) continue;
    const maxAge = attributes.find((part) => /^max-age=-?\d+$/i.test(part))?.slice(8);
    const expires = attributes.find((part) => /^expires=/i.test(part))?.slice(8);
    const ttl = maxAge !== undefined ? Number(maxAge) : expires ? Math.floor((Date.parse(expires) - now) / 1000) : ttlSec;
    if (Number.isFinite(ttl) && ttl <= 0) continue;
    if (Number.isFinite(ttl)) ttlSec = Math.min(ttlSec, ttl);
    cookies.push(pair);
  }
  return cookies.length ? { cookie: cookies.join("; "), ttlSec } : undefined;
}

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
  private readonly search;
  private readonly username;
  private readonly connections;
  private readonly scope;
  private readonly legacyScope;
  private readonly enabled;
  private deadline = 0;
  feedLookupBackoff?: FeedBackoff;
  missingFolderUntil?: number;
  searchSkipReason?: string;
  searchRetryAt?: number;

  private get feedBackoffKey(): string {
    return this.scope + ":search-backoff:v4";
  }

  private get authBackoffKey(): string {
    return this.scope + ":search-sign-in";
  }

  private get signInStatusKey(): string {
    return this.scope + ":search-last-sign-in";
  }

  lastSignIn(): SignInStatus | undefined {
    if (!this.enabled || !this.username) return;
    return this.cache.get<SignInStatus>(this.signInStatusKey) ?? undefined;
  }

  signInStatusText(): string | undefined {
    const state = this.lastSignIn();
    if (!state) {
      if (!this.enabled || !this.username) return;
      try {
        if (this.readSession()) return "Scene-FTP is using a saved search session.";
      } catch { /* Keep the health route available if secret access is denied. */ }
      return "Scene-FTP sign-in has not been attempted yet.";
    }
    return `Scene-FTP sign-in: login ${httpStatus(state.loginStatus)}, session ${httpStatus(state.sessionStatus)}, cookie ${state.cookiePresent ? "present" : "absent"}.`;
  }

  feedStatus(): { message: string; retryAt: number; status?: number } | undefined {
    if (!this.enabled || !this.username) return;
    const auth = this.cache.getStale<FeedBackoff>(this.authBackoffKey);
    if (auth) {
      return {
        message: signInReason(auth.status) + ": check username and password.",
        retryAt: auth.retryAt,
        status: auth.status,
      };
    }
    const state = this.cache.getStale<FeedBackoff>(this.feedBackoffKey);
    if (!state) return;
    const retryAt = Math.max(state.retryAt, this.env.now());
    const time = new Date(retryAt);
    const hour = String(time.getHours()).padStart(2, "0");
    const minute = String(time.getMinutes()).padStart(2, "0");
    const detail = state.status ? ` (the site answered ${state.status})` : "";
    return {
      message: `Scene-FTP search unavailable${detail}, retrying at ${hour}:${minute}`,
      retryAt,
      status: state.status,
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
    this.search = address(SEARCH_ADDRESS);
    this.username = String(settings.webdavUsername || "").trim();
    const connections = Number(settings.webdavConnections ?? 2);
    this.connections =
      Number.isInteger(connections) && connections >= 1 && connections <= 2
        ? connections
        : 2;
    // Preserve the cache namespaces used before and after the DAV href change.
    const legacyFeed = address(LEGACY_FEED_ADDRESS);
    const oldAddress = (value: ReturnType<typeof address>) => value &&
      { origin: value.origin, path: value.path, query: value.query };
    this.scope = "dav_v1:" + md5(JSON.stringify([this.share, legacyFeed, this.username]));
    this.legacyScope = "dav_v1:" + md5(JSON.stringify([
      oldAddress(this.share), oldAddress(legacyFeed), this.username,
    ]));
  }

  start(budgetMs?: number, searchTest = false): boolean {
    this.feedLookupBackoff = undefined;
    this.missingFolderUntil = undefined;
    this.searchSkipReason = undefined;
    this.searchRetryAt = undefined;
    if (
      !this.enabled ||
      !this.share ||
      this.share.query ||
      !this.search ||
      this.search.origin !== this.share.origin ||
      !this.username ||
      this.username.includes(":") ||
      (!searchTest && this.cache.get(this.scope + ":pause"))
    )
      return false;
    try {
      const password = this.env.secret?.get("webdavPassword");
      if (!password) return false;
      this.authorization = basicAuth(this.username, password);
      // Reserve time for the resolver's ordinary sources when the share misses.
      this.deadline =
        this.env.now() + (searchTest ? Math.min(4000, (budgetMs ?? 5000) - 100) :
          Math.min(REQUEST_BUDGET_MS, (budgetMs ?? 5000) - 3000));
      return this.deadline > this.env.now();
    } catch {
      return false;
    }
  }

  connectionStatus(): number | undefined {
    if (!this.enabled || !this.username) return;
    return this.cache.get<number>(this.scope + ":listing-status") ?? undefined;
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

  private request(req: HttpFetchRequest, basic = true) {
    const remaining = this.deadline - this.env.now();
    if (remaining < 100) return;
    try {
      return this.env.http.fetch({
        ...req,
        headers: basic ? { ...req.headers, Authorization: this.authorization } : req.headers,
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

  private readSession(): SearchSession | undefined {
    const raw = this.env.secret?.get(SESSION_SECRET);
    if (!raw) return;
    try {
      const session = JSON.parse(raw) as SearchSession;
      if (session?.scope === this.scope && typeof session.cookie === "string" && session.cookie) return session;
    } catch { /* Discard the unreadable session and sign in when needed. */ }
  }

  private signInFailure(status?: number): SearchResult {
    const previous = this.cache.getStale<FeedBackoff>(this.authBackoffKey);
    const stage = Math.min((previous?.stage ?? -1) + 1, LOGIN_BACKOFF_MS.length - 1);
    const delay = LOGIN_BACKOFF_MS[stage];
    const state = { stage, retryAt: this.env.now() + delay, status };
    this.cache.set(this.authBackoffKey, state, delay);
    return { authBackoff: state };
  }

  private searchWithSession(terms: string): SearchResult {
    const secrets = this.env.secret;
    if (!secrets || !this.search) return { deferred: true };
    const search = this.search;
    const query = encodeURIComponent(terms).replace(/%20/g, "+");
    const url = search.origin + search.path + `?q=${query}&page=1&pageSize=${SEARCH_LIMIT}` +
      `&sortorder=modified&sorttype=desc&scope=${encodeURIComponent(SEARCH_SCOPE)}`;

    const fetch = (cookie: string): SearchResult => {
      if (this.deadline - this.env.now() < 100) return { deferred: true };
      const response = this.request({ url, headers: { Accept: "application/json", Cookie: cookie } }, false);
      let rows: SearchRow[] | undefined;
      let resultCount: number | undefined;
      if (response?.status === 200) {
        try {
          const parsed = JSON.parse(response.body)?.r;
          if (Array.isArray(parsed)) {
            resultCount = parsed.length;
            rows = parsed.filter((row): row is SearchRow => row && typeof row.n === "string");
          }
        } catch { /* An invalid response is a search failure. */ }
      }
      this.env.log("info", `Scene-FTP search "${terms}": ${httpStatus(response?.status)}, results ${resultCount ?? "unavailable"}. ${url.slice(url.indexOf("?"))}`);
      return { response, rows, resultCount };
    };

    let attempt: SignInStatus | undefined;
    try {
      const cached = this.readSession();
      if (cached) {
        const result = fetch(cached.cookie);
        if (result.response?.status !== 401) return result;
        // Another resolve may already have replaced the expired session.
        const current = this.readSession();
        if (current && current.cookie !== cached.cookie) return fetch(current.cookie);
        if (current) secrets.set(SESSION_SECRET, "", 0);
      }

      const blocked = this.cache.get<FeedBackoff>(this.authBackoffKey);
      if (blocked) return { authBackoff: blocked };
      if (this.deadline - this.env.now() < 450 ||
        !this.cache.tryAcquireInterval(this.scope + ":search-login", LOGIN_INTERVAL_MS)) return { deferred: true };

      const password = secrets.get("webdavPassword");
      if (!password) return this.signInFailure();
      attempt = { cookiePresent: false, confirmed: false };
      const login = this.request({
        url: search.origin + "/api/auth/login",
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", Origin: search.origin },
        body: JSON.stringify({ username: this.username, password }),
      }, false);
      attempt.loginStatus = login?.status;
      attempt.cookiePresent = Object.entries(login?.headers ?? {}).some(([name, value]) =>
        name.toLowerCase() === "set-cookie" && Boolean(value));
      if (!login || login.status < 200 || login.status >= 300) return this.signInFailure(login?.status);
      if (JSON.parse(login.body)?.success !== true) return this.signInFailure(login.status);
      const session = sessionCookies(login.headers, this.env.now());
      if (!session) return this.signInFailure(login.status);

      if (this.deadline - this.env.now() < 100) return { deferred: true };
      const confirmed = this.request({
        url: search.origin + "/api/auth/session",
        headers: { Accept: "application/json", Cookie: session.cookie },
      }, false);
      attempt.sessionStatus = confirmed?.status;
      if (!confirmed || confirmed.status !== 200) return this.signInFailure(confirmed?.status);
      if (JSON.parse(confirmed.body)?.authenticated !== true) return this.signInFailure(confirmed.status);
      attempt.confirmed = true;

      const result = fetch(session.cookie);
      if (result.response?.status === 401) return this.signInFailure(401);
      secrets.set(SESSION_SECRET, JSON.stringify({ scope: this.scope, cookie: session.cookie }), session.ttlSec);
      if (this.cache.getStale(this.authBackoffKey)) this.cache.delete(this.authBackoffKey);
      return result;
    } catch {
      // Auth replies, request faults and session storage can contain private data.
      return this.signInFailure(attempt?.sessionStatus ?? attempt?.loginStatus);
    } finally {
      if (attempt) {
        this.env.log("info", `Scene-FTP sign-in: login ${httpStatus(attempt.loginStatus)}, session ${httpStatus(attempt.sessionStatus)}, cookie ${attempt.cookiePresent ? "present" : "absent"}.`);
        this.cache.set(this.signInStatusKey, attempt, 7 * 86_400_000);
      }
    }
  }

  testSearch(input: string, budgetMs?: number) {
    const terms = indexerQueryText(input.slice(0, 160)).toLowerCase();
    if (!terms || !this.start(budgetMs, true)) {
      const detail = terms ? "Check that Scene-FTP is enabled and its sign-in is saved."
        : "Enter an artist and album to test Scene-FTP search.";
      return { ok: false, detail, message: detail };
    }
    // The owner action runs a single uncached search using the same session policy.
    const result = this.searchWithSession(terms);
    const names = (result.rows ?? []).slice(0, 5).map((row) => row.n.split("/").filter(Boolean).pop()?.slice(0, 75) ?? "");
    const status = result.response?.status ?? result.authBackoff?.status;
    const detail = result.authBackoff ? signInReason(status)
      : result.deferred ? "Scene-FTP search could not start. Try again shortly."
        : `Scene-FTP search: ${httpStatus(status)}, ${result.resultCount ?? "unknown"} results.`;
    return {
      ok: result.rows !== undefined,
      detail: [detail, ...names].join("\n"),
      message: detail,
      status,
      resultCount: result.resultCount,
      names,
      signIn: this.lastSignIn(),
    };
  }

  folders(album: CanonicalAlbum): Folder[] {
    if (!this.search || !this.share) return [];
    const terms = albumSearchTerms(album);
    if (!terms) return [];
    const key = this.scope + ":search:v4:" + md5(terms);
    const noMatch = () => {
      this.searchSkipReason = `Scene-FTP search found no match for ${terms}`;
      this.searchRetryAt = this.env.now() + EMPTY_SEARCH_TTL_MS;
    };
    const cached = this.cache.get<Folder[]>(key);
    if (cached) {
      if (!cached.length) noMatch();
      return cached;
    }

    const backoff = this.cache.getStale<FeedBackoff>(this.feedBackoffKey);
    if (backoff && backoff.retryAt > this.env.now()) {
      this.feedLookupBackoff = backoff;
      return [];
    }
    const { response, deferred, authBackoff, rows, resultCount } = this.searchWithSession(terms);
    if (authBackoff || deferred) {
      this.feedLookupBackoff = authBackoff ?? { stage: 0, retryAt: this.env.now() + LOGIN_INTERVAL_MS };
      if (authBackoff) this.searchSkipReason = signInReason(authBackoff.status);
      return [];
    }
    if (!rows) {
      const status = response?.status === 200 ? undefined : response?.status;
      const stage = backoff
        ? Math.min(backoff.stage + 1, FEED_BACKOFF_MS.length - 1)
        : status === 503 ? -1 : 0;
      const delay = stage < 0 ? FEED_RETRY_MS : FEED_BACKOFF_MS[stage];
      const state = { stage, retryAt: this.env.now() + delay, status };
      this.cache.set(this.feedBackoffKey, state, delay);
      this.feedLookupBackoff = state;
      return [];
    }
    if (backoff) this.cache.delete(this.feedBackoffKey);

    const folders = new Map<string, Folder>();
    for (const row of rows.slice(0, SEARCH_LIMIT)) {
      const path = row.t === "d" ? row.n : row.n.slice(0, row.n.lastIndexOf("/"));
      // Search returns decoded web UI paths, including literal plus signs.
      if (!path.startsWith(SEARCH_SCOPE + "/")) continue;
      const wire = this.share.path + path.slice(1).split("/").map(encodeURIComponent).join("/").replace(/\/?$/, "/");
      const title = this.releaseFolderTitle(wire);
      if (title) folders.set(wire, { path: wire, title });
    }
    const result = [...folders.values()];
    if (!result.length) noMatch();
    if (result.length || resultCount === 0) {
      this.cache.set(key, result, result.length ? SEARCH_TTL_MS : EMPTY_SEARCH_TTL_MS);
    }
    return result;
  }

  legacyFolders(album: CanonicalAlbum): Folder[] {
    if (!this.share) return [];
    const folders = new Map<string, Folder>();
    const add = (path: string) => {
      const canonical = safePath(path);
      const title = this.releaseFolderTitle(path);
      if (canonical && title) folders.set(canonical, { path, title });
    };
    for (const scope of [this.legacyScope, this.scope]) {
      for (const suffix of [":search:", ":search:v2:"]) {
        const entries = this.cache.getStale<Folder[]>(scope + suffix + album.id);
        for (const folder of entries ?? []) add(folder.path);
      }
    }
    // Older plugins keyed DAV listings by a path hash. Use their href parents
    // as discovery hints only, since the old code rewrote the listed hrefs.
    const artist = normalizeText(album.artistName);
    const title = normalizeText(coreReleaseTitle(album.title));
    if (!artist || !title) return [...folders.values()];
    const words = title.split(" ").filter((word) => !/^(?:a|an|at|of|the)$/.test(word));
    if (!words.length) return [...folders.values()];
    const prefix = this.legacyScope + ":folder:";
    const keys = this.env.kv.list(prefix).slice(0, LEGACY_FOLDER_READ_LIMIT);
    for (const key of keys) {
      if (this.deadline - this.env.now() < 400) break;
      const files = this.cache.getStale<AudioFile[]>(key);
      const url = files?.[0]?.url;
      if (typeof url !== "string") continue;
      const parsed = address(url);
      if (parsed?.origin !== this.share.origin) continue;
      const path = parsed.wirePath.slice(0, parsed.wirePath.lastIndexOf("/") + 1);
      const name = this.releaseFolderTitle(path);
      if (!name) continue;
      const normalized = normalizeText(name);
      if (normalized.includes(artist) && words.every((word) => normalized.includes(word))) add(path);
    }
    return [...folders.values()];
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
      for (const name of new Set([title.trim(), title.replace(/_/g, " ").trim()])) {
        const section = /(?:^|[-_ ])FLAC(?:[-_ ]|$)/i.test(name) ? "LOSSLESS" : "MP3";
        const spellings = /-FTP$/i.test(name) ? [name] : [name, name + "-FTP"];
        for (const spelling of spellings) {
          const folder = this.musicFolder(section, spelling);
          folders.set(folder.path, folder);
        }
      }
    }
    return [...folders.values()];
  }

  files(folder: Folder, requireHead = false): AudioFile[] {
    if (!this.share || !this.releaseFolderTitle(folder.path) || /[?#\s]/.test(folder.path)) return [];
    const canonicalFolder = safePath(folder.path)!;
    const key = this.scope + ":folder:v2:" + md5(canonicalFolder);
    const cached = this.cache.get<{ files: AudioFile[]; missingUntil?: number }>(key);
    if (cached) {
      if (cached.missingUntil) this.noteMissingFolder(cached.missingUntil);
      return cached.files;
    }
    if (requireHead) {
      const head = this.request({ method: "HEAD", url: this.share.origin + folder.path });
      if (head?.status === 404) this.cacheMissingFolder(key);
      if (!head || head.status < 200 || head.status >= 300) return [];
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
      this.cacheMissingFolder(key);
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

  private cacheMissingFolder(key: string): void {
    const missingUntil = this.env.now() + SEARCH_TTL_MS;
    this.noteMissingFolder(missingUntil);
    this.cache.set(key, { missingUntil, files: [] }, SEARCH_TTL_MS);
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
