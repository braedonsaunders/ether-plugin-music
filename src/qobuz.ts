import type { HostEnv, KindItem, PlayableSource, QobuzQuality } from "./types.ts";
import { rethrowHostFault } from "./kv.ts";
import { md5 } from "./md5.ts";

const WEB = "https://play.qobuz.com";
const API = "https://www.qobuz.com/api.json/0.2";
const STREAM_HOST = /^https:\/\/streaming-qobuz-std\.akamaized\.net\/file\?[^#\s]+$/;
const APP_CACHE = "qobuzApp";
const SESSION_CACHE = "qobuzSession";
const FORMATS = { best: [27, 7, 6, 5], cd: [6, 5], mp3: [5] };
const TIER_RESTRICTION = /\bFormatRestrictedBy(?:Subscription|UserOffer|UserSubscription|AccountTier)\b/i;

interface AppCredentials {
  id: string;
  secrets: string[];
}

interface Album {
  id: string;
  upc?: string;
  title?: string;
  version?: string;
  tracks?: { items?: Track[] };
  streamable?: boolean;
}

interface Track {
  id: number;
  isrc?: string;
  title?: string;
  version?: string;
  duration?: number;
  performer?: { name?: string };
  album?: Album;
  track_number?: number;
  media_number?: number;
  parental_warning?: boolean;
  streamable?: boolean;
}

interface FileUrl {
  track_id?: number;
  format_id?: number;
  mime_type?: string;
  duration?: number;
  url?: string;
  sample?: boolean;
  file_type?: string;
  restrictions?: Array<{ code?: string }>;
}

class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }

  get authRejected(): boolean {
    return this.status < 500 && !this.signature &&
      (this.status === 401 || /(?:invalid|missing|expired|incorrect).*auth[_ -]token|auth[_ -]token.*(?:invalid|expired)/i.test(this.message));
  }

  get refreshable(): boolean {
    return this.authRejected || this.signature ||
      (this.status < 500 && /(?:invalid|missing|expired|incorrect).*app[_ -]id/i.test(this.message));
  }

  get signature(): boolean {
    return this.status < 500 && /signature|request.sig/i.test(this.message);
  }

  get tierRestricted(): boolean {
    return this.status < 500 && (TIER_RESTRICTION.test(this.message) ||
      /format restricted by (?:your )?(?:subscription|account tier)/i.test(this.message));
  }
}

function decodeSeed(encoded: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const ch of encoded.replace(/=+$/, "")) {
    const digit = alphabet.indexOf(ch);
    if (digit < 0) return "";
    value = (value << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode((value >>> bits) & 255);
    }
  }
  return out;
}

// Read the public player bundle without executing any of its code.
export function parseAppCredentials(bundle: string): AppCredentials {
  const id = bundle.match(/production\s*:\s*\{\s*api\s*:\s*\{\s*appId\s*:\s*["'](\d{9})["']/)?.[1];
  const seeds = Array.from(bundle.matchAll(/\.initialSeed\(["']([\w+/=]+)["'],\s*window\.utimezone\.(\w+)\)/g));
  // The player prefers the second timezone seed. Try other seeds on signature rejection.
  const order = [...seeds.slice(1, 2), ...seeds.slice(0, 1), ...seeds.slice(2)];
  const tails = new Map(Array.from(bundle.matchAll(
    /name\s*:\s*["'][\w-]+\/(\w+)["']\s*,\s*info\s*:\s*["']([\w+/=]+)["']\s*,\s*extras\s*:\s*["']([\w+/=]+)["']/g,
  ), ([, zone, info, extras]) => [zone.toLowerCase(), info + extras]));
  const secrets = new Set<string>();
  for (const [, seed, zone] of order) {
    const tail = tails.get(zone.toLowerCase());
    const secret = tail && decodeSeed((seed + tail).slice(0, -44));
    if (secret && /^[\x21-\x7e]+$/.test(secret)) secrets.add(secret);
  }
  if (!id || !secrets.size) throw new Error("Qobuz player credentials unavailable");
  return { id, secrets: [...secrets] };
}

// A short, secret-free reason for the setup test.
function failureReason(error: unknown): string {
  if (error instanceof ApiError) {
    const said = error.message.replace(/\s+/g, " ").trim().slice(0, 160);
    return said ? `Qobuz replied "${said}" (${error.status}).` : `Qobuz replied with status ${error.status}.`;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/timed out|expired/i.test(message)) return "Qobuz took too long to answer. Try again.";
  if (/credentials unavailable|bundle unavailable|player unavailable/i.test(message)) {
    return "couldn't read the Qobuz web player. Qobuz may have changed it; update the Music plugin.";
  }
  return message.slice(0, 160) || "unknown error.";
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function folded(value: unknown): string {
  return text(value).normalize("NFC").toLowerCase().replace(/[’‘]/g, "'").replace(/[–—]/g, "-").replace(/\s+/g, " ");
}

function titleMatches(title: string, version: string | undefined, expected: string): boolean {
  const base = folded(title);
  const suffix = folded(version);
  const target = folded(expected);
  if (!base || !target) return false;
  return suffix
    ? [`${base} (${suffix})`, `${base} - ${suffix}`, `${base} [${suffix}]`].includes(target)
    : base === target;
}

function isrc(value: unknown): string {
  const code = text(value).toUpperCase().replace(/-/g, "");
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(code) ? code : "";
}

function upc(value: unknown): string {
  const digits = text(value);
  return /^\d{12,14}$/.test(digits) ? digits.replace(/^0+/, "") : "";
}

function nearDuration(actual: unknown, expected: unknown): boolean {
  const seconds = Number(expected);
  return typeof actual === "number" && Number.isFinite(actual) && actual > 0 &&
    Number.isFinite(seconds) && seconds > 0 && Math.abs(actual - seconds) <= 2;
}

function query(values: Record<string, string | number>): string {
  return Object.entries(values).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
}

function trackIsrc(item: KindItem): string {
  return isrc(item.hints?.isrc) || isrc(item.fields?.isrc) || isrc(item.recording?.replace(/^isrc:/i, ""));
}

export function matchTrack(candidates: Track[], item: KindItem, album?: Album): Track | undefined {
  const code = trackIsrc(item);
  const albumTitle = text(item.hints?.albumTitle || item.fields?.albumTitle);
  const artist = folded(item.hints?.trackArtistName || item.fields?.artistName || item.hints?.artistName);
  const duration = item.hints?.durationSec || item.fields?.duration;
  const barcode = upc(item.hints?.upc || item.fields?.upc);

  const playable = candidates.filter((track) => Number.isSafeInteger(track?.id) && track.id > 0 && track.streamable === true);
  const exact = playable.filter((track) => code && isrc(track.isrc) === code);
  if (exact.length) {
    const sameRelease = exact.find((track) => barcode && upc((track.album || album)?.upc) === barcode);
    return sameRelease || exact[0];
  }

  const sameAlbum = Boolean(album && barcode && upc(album.upc) === barcode);
  const disc = Number(item.hints?.disc ?? item.fields?.disc);
  const number = Number(item.hints?.trackNumber);
  const positions = new Map<number, number>();
  if (sameAlbum && disc === 1 && candidates.some((track) => Number(track.media_number) > 1)) {
    const sorted = [...candidates].sort((a, b) =>
      Number(a.media_number) - Number(b.media_number) || Number(a.track_number) - Number(b.track_number));
    if (sorted.every((track, i) => {
      const previous = sorted[i - 1];
      return Number(track.media_number) >= 1 && (previous?.media_number === track.media_number
        ? track.track_number === Number(previous?.track_number) + 1
        : track.track_number === 1);
    })) {
      sorted.forEach((track, i) => positions.set(track.id, i + 1));
    }
  }

  const strict = playable.filter((track) => {
    const release = track.album || album;
    const remoteCode = isrc(track.isrc);
    if (code && remoteCode && remoteCode !== code) return false;
    if (!titleMatches(track.title || "", track.version, item.title) || !nearDuration(track.duration, duration)) return false;
    if (!artist || folded(track.performer?.name) !== artist) return false;
    if (typeof item.fields?.explicit === "boolean" && typeof track.parental_warning === "boolean" &&
      item.fields.explicit !== track.parental_warning) return false;
    if (sameAlbum) {
      if (number > 0 && disc > 0 && track.track_number === number && track.media_number === disc) return true;
      return positions.get(track.id) === number;
    }
    return Boolean(release && albumTitle && (folded(release.title) === folded(albumTitle) ||
      titleMatches(release.title || "", release.version, albumTitle)));
  });
  const sameRelease = strict.filter((track) => barcode && upc((track.album || album)?.upc) === barcode);
  const unique = new Map((sameRelease.length ? sameRelease : strict).map((track) => [track.id, track]));
  return unique.size === 1 ? unique.values().next().value : undefined;
}

export class QobuzSource {
  private deadline = 0;

  private env: HostEnv;
  private settings: Record<string, unknown>;

  constructor(env: HostEnv, settings: Record<string, unknown>) {
    this.env = env;
    this.settings = settings;
  }

  private fetch(url: string, request: { method?: string; body?: string; headers?: Record<string, string> } = {}, capMs = 1500) {
    const timeoutMs = Math.min(this.deadline - this.env.now(), capMs);
    if (timeoutMs < 50) throw new Error("Qobuz lookup expired");
    try {
      return this.env.http.fetch({ url, ...request, timeoutMs });
    } catch (error) {
      // Ether maps the individual HTTP timeout to this fault even while the route can continue.
      if (error instanceof Error && error.message.includes("host call timed out")) {
        throw new Error("Qobuz request timed out");
      }
      throw error;
    }
  }

  private playerResource(path: string): string {
    // The player bundle is several megabytes; give it the rest of the deadline.
    const response = this.fetch(WEB + path, {}, 10000);
    if (response.status !== 200) throw new Error("Qobuz player unavailable");
    return response.body;
  }

  private app(refresh: boolean): AppCredentials {
    const secrets = this.env.secret!;
    const cached = !refresh && secrets.get(APP_CACHE);
    if (cached) {
      try {
        const app = JSON.parse(cached) as AppCredentials;
        if (app.id && app.secrets?.length) return app;
      } catch { /* Fetch the player again if the cached value is unreadable. */ }
    }
    const path = this.playerResource("/login").match(
      /<script\b[^>]*\bsrc=["'](?:https:\/\/play\.qobuz\.com)?(\/resources\/[\w.-]+\/bundle\.js)["']/i,
    )?.[1];
    if (!path) throw new Error("Qobuz player bundle unavailable");
    const app = parseAppCredentials(this.playerResource(path));
    secrets.set(APP_CACHE, JSON.stringify(app), 30 * 24 * 3600);
    return app;
  }

  private api<T>(endpoint: string, app: AppCredentials, token: string, values: Record<string, string | number>, post = false): T {
    const headers: Record<string, string> = { "X-App-Id": app.id };
    if (token) headers["X-User-Auth-Token"] = token;
    const params = query(values);
    if (post) headers["Content-Type"] = "application/x-www-form-urlencoded";
    const response = this.fetch(`${API}/${endpoint}${!post && params ? "?" + params : ""}`,
      post ? { method: "POST", headers, body: params } : { headers });
    let data;
    try { data = JSON.parse(response.body); } catch { throw new ApiError(response.status, ""); }
    if (response.status !== 200 || data?.status === "error") {
      throw new ApiError(response.status, text(data?.message));
    }
    return data as T;
  }

  private withAccount<T>(operation: (app: AppCredentials, token: string) => T, test = false): T | undefined {
    const secrets = this.env.secret;
    if (!secrets || (!test && this.settings["integration.qobuz.enabled"] === false)) return;
    const suppliedToken = secrets.get("qobuzToken").trim();
    const email = suppliedToken ? "" : secrets.get("qobuzEmail").trim();
    const password = email ? secrets.get("qobuzPassword") : "";
    if (!suppliedToken && (!email || !password)) return;
    // Bind the derived session to the current sign-in fields and app ID. This value stays sealed.
    const binding = password ? md5(JSON.stringify([email, password])) : "";
    for (const refresh of [false, true]) {
      try {
        const app = this.app(refresh);
        let token = suppliedToken;
        if (!token && !refresh && !test) {
          try {
            const cached = JSON.parse(secrets.get(SESSION_CACHE) || "null");
            if (cached?.binding === binding && cached.appId === app.id) token = text(cached.token);
          } catch { /* Sign in again if the cache is unreadable. */ }
        }
        if (!token) {
          const result = this.api<{ user_auth_token?: string }>("user/login", app, "", {
            email, password: md5(password), app_id: app.id,
          }, true);
          token = text(result?.user_auth_token);
          if (!token) return;
          secrets.set(SESSION_CACHE, JSON.stringify({ binding, appId: app.id, token }), 3600);
        }
        const result = operation(app, token);
        this.recordHealth("ok");
        return result;
      } catch (error) {
        if (!(error instanceof ApiError) || !error.refreshable) throw error;
        if (error.authRejected) this.recordHealth("error");
        if (refresh) throw error;
        secrets.set(APP_CACHE, "", 0);
        if (!suppliedToken) secrets.set(SESSION_CACHE, "", 0);
      }
    }
  }

  private recordHealth(health: "ok" | "error"): void {
    const key = "integration.qobuz.status";
    const value = JSON.stringify({ health });
    try {
      if (this.env.kv.get(key) !== value) this.env.kv.put(key, value);
    } catch (error) {
      rethrowHostFault(error);
    }
  }

  /** Fetch player credentials when they are missing, inside the health route's budget. */
  warm(): void {
    const secrets = this.env.secret;
    if (!secrets || this.settings["integration.qobuz.enabled"] === false) return;
    try {
      if (secrets.get(APP_CACHE)) return;
      if (!secrets.get("qobuzToken").trim() && !secrets.get("qobuzEmail").trim()) return;
      this.deadline = this.env.now() + 4000;
      this.app(true);
    } catch (error) {
      rethrowHostFault(error);
    }
  }

  testConnection(): { ok: boolean; message: string } {
    this.deadline = this.env.now() + 15000;
    try {
      const ok = this.withAccount((app, token) => {
        const result = this.api<{ id?: number }>("user/get", app, token, { user_id: "me" });
        if (!(Number(result?.id) > 0)) throw new ApiError(401, "");
        return true;
      }, true);
      if (ok) return { ok: true, message: "Connected to Qobuz" };
      return { ok: false, message: "Enter a Qobuz sign-in token or your email and password." };
    } catch (error) {
      rethrowHostFault(error);
      if (error instanceof ApiError && error.authRejected) {
        return { ok: false, message: "Qobuz didn't accept this sign-in. Copy a fresh token and try again." };
      }
      return { ok: false, message: `Could not connect to Qobuz: ${failureReason(error)}` };
    }
  }

  private track(item: KindItem, app: AppCredentials, token: string): Track | undefined {
    const barcode = upc(item.hints?.upc || item.fields?.upc);
    const code = trackIsrc(item);
    if (barcode) {
      try {
        // Qobuz often uses the release UPC as its album ID, including its leading zeroes.
        const album = this.api<Album>("album/get", app, token, {
          album_id: text(item.hints?.upc || item.fields?.upc), limit: 100,
        });
        if (album.streamable !== false && upc(album.upc) === barcode && Array.isArray(album.tracks?.items)) {
          // A unique same-release match has already passed title, artist, duration,
          // position and any available ISRC check. Leave time to request its stream.
          const match = matchTrack(album.tracks.items, item, album);
          if (match) return match;
        }
      } catch (error) {
        if (!(error instanceof ApiError) || error.refreshable || ![400, 404].includes(error.status)) throw error;
      }
    }
    const searches = [code, [item.hints?.trackArtistName || item.fields?.artistName || item.hints?.artistName, item.title]
      .map(text).filter(Boolean).join(" ")].filter(Boolean);
    for (const term of searches) {
      const result = this.api<{ tracks?: { items?: Track[] } }>("track/search", app, token, { query: term, limit: 30 });
      const tracks = result?.tracks?.items;
      if (!Array.isArray(tracks)) continue;
      // An identifier search can only prove an identifier match.
      const matches = term === code ? tracks.filter((track) => isrc(track?.isrc) === code) : tracks;
      const match = matchTrack(matches, item);
      if (match) return match;
    }
  }

  private file(track: Track, app: AppCredentials, token: string, format: number): FileUrl {
    for (const secret of app.secrets) {
      const ts = Math.floor(this.env.now() / 1000);
      try {
        return this.api<FileUrl>("track/getFileUrl", app, token, {
          track_id: track.id, format_id: format, intent: "stream", request_ts: ts,
          request_sig: md5(`trackgetFileUrlformat_id${format}intentstreamtrack_id${track.id}${ts}${secret}`),
        });
      } catch (error) {
        if (!(error instanceof ApiError) || !error.signature || secret === app.secrets[app.secrets.length - 1]) throw error;
      }
    }
    throw new Error("Qobuz player credentials unavailable");
  }

  resolve(item: KindItem, quality: QobuzQuality): PlayableSource | undefined {
    // Leave time for Ether's existing resolver if Qobuz is slow.
    this.deadline = this.env.now() + 1700;
    try {
      return this.withAccount((app, token) => {
        const track = this.track(item, app, token);
        if (!track) {
          this.env.log("debug", "Qobuz found no playable match for the track.", item.id);
          return;
        }
        for (const format of FORMATS[quality]) {
          let file: FileUrl;
          try {
            file = this.file(track, app, token, format);
          } catch (error) {
            if (error instanceof ApiError && error.tierRestricted) continue;
            throw error;
          }
          const restrictions = (file.restrictions || []).map((restriction) => restriction.code || "");
          if (restrictions.some((code) => TIER_RESTRICTION.test(code))) continue;
          if (restrictions.some((code) => code !== "FormatRestrictedByFormatAvailability")) return;
          const actual = file.format_id;
          const compatible = actual === format || (quality === "best" &&
            restrictions.includes("FormatRestrictedByFormatAvailability") && actual !== undefined &&
            FORMATS.best.indexOf(actual) > FORMATS.best.indexOf(format));
          const mime = actual === 5 ? "audio/mpeg" : "audio/flac";
          if (!compatible || file.track_id !== track.id || file.mime_type !== mime || file.sample ||
            (file.file_type && file.file_type !== "full") || !nearDuration(file.duration, track.duration) ||
            !file.url || !STREAM_HOST.test(file.url)) return;
          const now = Math.floor(this.env.now() / 1000);
          const signedExpiry = Number(file.url.match(/[?&]etsp=(\d+)(?=&|$)/)?.[1]);
          const expiresAt = Number.isSafeInteger(signedExpiry) ? Math.min(now + 30, signedExpiry) : now + 30;
          if (expiresAt <= now) return;
          return {
            id: "qobuz",
            label: "Qobuz",
            pattern: "direct",
            mime,
            url: file.url,
            durationSec: file.duration,
            expiresAt,
          };
        }
      });
    } catch (error) {
      rethrowHostFault(error);
      this.env.log("debug", "Qobuz could not complete the track lookup.", item.id);
    }
  }
}
