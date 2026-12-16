import type {
  EtherRequest,
  EtherResponse,
  HostEnv,
  KindBrowseRequest,
  KindExpandRequest,
  KindMatchRequest,
  KindResolveRequest,
} from "./types.ts";
import { defaultHostEnv, KVCache, readSettings, rethrowHostFault } from "./kv.ts";
import { DeezerClient, RateLimitError } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { LrclibClient } from "./lrclib.ts";
import { MusicCatalog } from "./catalog.ts";
import { AlbumResolver, deadlineBudgetMs } from "./resolver.ts";
import { SUBSONIC_PREFIX, SubsonicAdapter, hostedSubsonicHost, setServerVersion } from "./subsonic.ts";
import { QobuzSource } from "./qobuz.ts";
import { WebDAVSource } from "./webdav.ts";

import { SubsonicSource } from "./subsonic-source.ts";

export const PLUGIN_VERSION = "0.4.12";
setServerVersion(PLUGIN_VERSION);

function parseBody(req: EtherRequest): Record<string, any> {
  if (typeof req.body === "string") {
    try {
      return req.body.trim() ? JSON.parse(req.body) : {};
    } catch {
      return {};
    }
  }
  if (req.body && typeof req.body === "object") {
    return req.body as Record<string, any>;
  }
  return {};
}

function queryParam(req: EtherRequest, key: string): string {
  const v = req.query?.[key];
  if (Array.isArray(v)) return String(v[0] || "");
  return v ? String(v) : "";
}

export function createHandler(env?: HostEnv, subsonicHost?: () => import("./subsonic.ts").SubsonicHost) {
  let legacySceneIndexRemoved = false;
  return function handleRequest(req: EtherRequest): EtherResponse {
    const host = env || defaultHostEnv();
    const startedAt = host.now();
    const path = String(req.path || "");
    const resolving = path === "/ether/v1/kinds/music/resolve";
    const rawSettings = req.settings && Object.keys(req.settings).length ? req.settings : host.settings.get();
    const settings = readSettings(host, rawSettings);
    const settingsReadyAt = host.now();
    const tracing = resolving && settings.playbackSources?.includes("webdav") &&
      rawSettings["integration.scene-ftp.enabled"] !== false && Boolean(rawSettings.webdavUsername);
    const cache = new KVCache(host, tracing);
    const isBackgroundSync =
      path === "/ether/v1/kinds/music/browse" || path === "/ether/v1/kinds/music/changes";
    const dz = new DeezerClient(host, cache, isBackgroundSync);
    const mb = new MusicBrainzClient(host, cache);
    const lrc = new LrclibClient(host, cache);
    const catalog = new MusicCatalog(host, cache, dz, mb, settings);
    const qobuz = new QobuzSource(host, rawSettings);
    const webdav = new WebDAVSource(host, cache, rawSettings);
    const source = new SubsonicSource(host, rawSettings);
    const resolver = new AlbumResolver(host, cache, catalog, settings, qobuz, webdav, source);

    const body = parseBody(req);
    const handlerReadyAt = host.now();

    try {
      if (!legacySceneIndexRemoved && (path === "/health" || path === "/ether/health" || resolving ||
        path === "/ether/v1/setup/test-scene-ftp-search")) legacySceneIndexRemoved = cache.purgeLegacySceneIndex();
      // Health, configure, and test routes (EPP/1)
      if (path === "/health" || path === "/ether/health") {
        // Playback has under two seconds for Qobuz, too little to download the
        // player bundle. Health has five, so refresh missing credentials here.
        qobuz.warm();
        const feed = webdav.feedStatus();
        return { status: 200, body: {
          ok: true,
          status: feed ? "attention" : "ok",
          reason: feed?.message ?? webdav.signInStatusText(),
          sceneFtpSignIn: webdav.lastSignIn(),
          plugin: "ether.music",
          version: PLUGIN_VERSION,
        } };
      }
      if (path === "/ether/v1/setup/test-subsonic-source") {
        return { status: 200, body: source.setup() };
      }
      if (path === "/ether/v1/setup/test-qobuz") {
        return { status: 200, body: qobuz.testConnection() };
      }
      if (path === "/ether/test") {
        const startMs = host.now();
        const details: string[] = [];
        const chartSample = dz.getGlobalChartArtists(1);
        const deezerOk = chartSample.length > 0;
        details.push(deezerOk ? `Deezer catalog API: reachable (${chartSample[0].name})` : "Deezer catalog API: unreachable");

        let idxCount = 0;
        let usenetCount = 0;
        let torrentCount = 0;
        let cachedCount = 0;
        try {
          const sr = host.sources.resolve({
            kind: "indexer_search",
            query: "Daft Punk Discovery",
            category: settings.newznabCategories,
            firstResults: true,
            settleMs: 300,
            timeoutMs: 2500,
          });
          const cands = Array.isArray(sr?.candidates) ? sr.candidates : [];
          idxCount = cands.length;
          const hashes: string[] = [];
          for (const c of cands) {
            if (c.nzbUrl && !c.infoHash && !c.magnet) usenetCount++;
            else torrentCount++;
            if (c.infoHash && !c.cached) hashes.push(c.infoHash.toLowerCase());
            if (c.cached) cachedCount++;
          }
          if (hashes.length > 0 && host.now() - startMs < 6000) {
            const dc = host.sources.resolve({ kind: "debrid_check", infoHashes: hashes.slice(0, 25) });
            const cachedSet = new Set<string>();
            for (const h of dc?.candidates || []) {
              if (h.infoHash && h.cached) cachedSet.add(h.infoHash.toLowerCase());
            }
            for (const c of cands) {
              if (c.infoHash && cachedSet.has(c.infoHash.toLowerCase()) && !c.cached) {
                c.cached = true;
                cachedCount++;
              }
            }
          }
          details.push(
            `Audio sources (cats ${settings.newznabCategories}): ${idxCount} releases (${usenetCount} Usenet, ${torrentCount} Torrent, ${cachedCount} Debrid bulk-cached)`
          );
          if (idxCount === 0) {
            details.push(
              "No audio releases returned. Stremio addons (e.g. Torrentio) do not support audio category searches; configure a Newznab, Torznab (Prowlarr/Jackett), or audio-capable Cardigann indexer."
            );
          } else if (torrentCount > 0 && cachedCount === 0 && usenetCount === 0) {
            details.push(
              "Bulk debrid cache check returned 0 hits; providers without bulk cache checks (Real-Debrid, AllDebrid, Debrid-Link) are verified on demand during track resolution."
            );
          }
        } catch (err) {
          rethrowHostFault(err);
          details.push(`Audio source check error: ${err instanceof Error ? err.message : String(err)}`);
        }

        return {
          status: 200,
          body: {
            ok: deezerOk,
            message: deezerOk
              ? idxCount > 0
                ? `Music plugin ready (Deezer OK, ${idxCount} audio sample releases found; concert categories ${settings.concertNewznabCategories}).`
                : `Deezer OK, but 0 audio releases found for categories ${settings.newznabCategories} — add a Newznab, Torznab, or audio-capable Cardigann indexer.`
              : "Could not reach Deezer metadata API.",
            details,
          },
        };
      }
      if (path === "/ether/configure") {
        return { status: 200, body: { ok: true } };
      }

      // Subsonic / OpenSubsonic frontend adapter (/subsonic on Ether).
      if (path === SUBSONIC_PREFIX || path.startsWith(SUBSONIC_PREFIX + "/")) {
        const adapter = new SubsonicAdapter(
          (subsonicHost || hostedSubsonicHost)(),
          {
            lyrics: (q) => lrc.getLyrics(q),
          },
          host,
          req.headers || {}
        );
        return adapter.handle(String(req.method || "GET").toUpperCase(), path.slice(SUBSONIC_PREFIX.length) || "/", req.query);
      }

      // 1. Browse (3-level artist -> album -> track)
      if (path === "/ether/v1/kinds/music/browse") {
        const browseReq: KindBrowseRequest = {
          parentId: String(body.parentId || queryParam(req, "parentId") || ""),
          level: String(body.level || queryParam(req, "level") || "artist"),
          cursor: String(body.cursor || queryParam(req, "cursor") || ""),
          limit: Number(body.limit || queryParam(req, "limit") || 200),
          sort: body.sort ? String(body.sort) : undefined,
          desc: Boolean(body.desc),
        };
        if (browseReq.parentId?.startsWith("ss-") || browseReq.cursor?.startsWith("ss:")) {
          const page = source.browse(browseReq.parentId || "", browseReq.cursor?.replace(/^ss:/, "") || "", browseReq.limit || 200);
          if (!browseReq.parentId?.startsWith("ss-") && page.nextCursor) page.nextCursor = "ss:" + page.nextCursor;
          return { status: 200, body: page };
        }
        const page = catalog.browse(browseReq);
        if (!page.nextCursor &&
          ((browseReq.level === "artist" && !browseReq.parentId) || browseReq.level === "album") &&
          source.hasChildren(browseReq.parentId || "")) {
          page.nextCursor = "ss:0";
        }
        return { status: 200, body: page };
      }

      // 2. Incremental changes (never wipes viewer-searched / expanded / played items)
      if (path === "/ether/v1/kinds/music/changes") {
        const since = String(body.since || body.cursor || queryParam(req, "since") || queryParam(req, "cursor") || "");
        // Keep discovery's cursor independent of the connected server's walk.
        const previous = since.startsWith("ss:") ? JSON.parse(since.slice(3)) as {
          discovery: string; source: string; pages?: number; discoveryNext?: boolean;
        } : { discovery: since, source: "" };
        if (since && !previous.discoveryNext && (source.available || source.hasIndex) && body.onDemand === true) {
          const page = source.changes(previous.source);
          const pages = (previous.pages ?? 0) + 1;
          const complete = !page.complete && pages >= 900;
          return { status: 200, body: {
            ...page, complete, nextCursor: "ss:" + JSON.stringify({
              discovery: previous.discovery, source: page.nextCursor ?? previous.source,
              pages: complete || page.complete ? 0 : pages, discoveryNext: page.complete,
            }),
          } };
        }
        const page = catalog.changes(previous.discovery);
        return { status: 200, body: {
          ...page, nextCursor: "ss:" + JSON.stringify({
            discovery: page.nextCursor ?? previous.discovery, source: previous.source,
            discoveryNext: !page.complete && previous.discoveryNext,
          }),
        } };
      }

      // 3. Live search across artists, albums, and tracks
      if (path === "/ether/v1/kinds/music/search") {
        const query = String(body.query || queryParam(req, "query") || queryParam(req, "q") || "");
        const limit = Number(body.limit || queryParam(req, "limit") || 40);
        return { status: 200, body: catalog.search(query, limit) };
      }

      // Older hosts stop at empty cursor pages. Their expansion job runner
      // can continue an empty decade search without taking another job slot.
      if (path === "/ether/job/expand-decade") {
        const cursor = typeof body.continuation === "string"
          ? body.continuation
          : String(Number(body.cursor || 0) + 1);
        const page = catalog.expand({ facet: "decade", value: String(body.value || ""), cursor });
        return {
          status: 200,
          body: page.cursor
            ? { items: page.items, continueInMs: 0, continuation: page.cursor }
            : { items: page.items, done: true },
        };
      }

      // 4. On-demand facet expansion (genres, decades, featuredArtists)
      if (path === "/ether/v1/kinds/music/expand") {
        const expandReq: KindExpandRequest = {
          facet: body.facet ? String(body.facet) : undefined,
          value: body.value ? String(body.value) : undefined,
          valueId: typeof body.valueId === "number" ? body.valueId : undefined,
          parentId: body.parentId ? String(body.parentId) : undefined,
          level: body.level ? String(body.level) : undefined,
          cursor: body.cursor ? String(body.cursor) : undefined,
        };
        if (expandReq.parentId &&
          (expandReq.parentId.startsWith("ss-") || expandReq.cursor?.startsWith("ss:"))) {
          const page = source.browse(expandReq.parentId, expandReq.cursor?.replace(/^ss:/, "") || "", 200);
          const cursor = page.nextCursor && !expandReq.parentId.startsWith("ss-")
            ? "ss:" + page.nextCursor : page.nextCursor;
          return { status: 200, body: { items: page.items, cursor } };
        }
        try {
          const page = catalog.expand(expandReq);
          if (!page.cursor && !page.nextCursor && expandReq.parentId?.startsWith("ar-") &&
            source.hasChildren(expandReq.parentId)) page.cursor = "ss:0";
          if (expandReq.facet === "decade" && !page.items?.length && page.cursor) {
            return { status: 200, body: { items: [], job: "/ether/job/expand-decade" } };
          }
          return { status: 200, body: page };
        } catch (err) {
          if (err instanceof Error && /catalogue unavailable/.test(err.message)) {
            // Not a complete answer: Ether keeps the expansion failed and tries again later.
            return { status: 503, body: { error: { code: "upstream_unavailable", message: err.message } } };
          }
          throw err;
        }
      }

      // 5. Direct item lookup
      if (path.startsWith("/ether/v1/kinds/music/items/")) {
        const rawId = path.slice("/ether/v1/kinds/music/items/".length);
        const id = decodeURIComponent(rawId);
        const item = id.startsWith("ss-") ? source.item(id) : catalog.getItem(id);
        if (!item) {
          return { status: 404, body: { error: { code: "not_found", message: "Item not found." } } };
        }
        return { status: 200, body: item };
      }

      // 6. Track playback resolution (album-unit cached)
      if (resolving) {
        const resolveReq = body as KindResolveRequest;
        const resolveAt = host.now();
        if (!tracing) return resolver.resolveHttp(resolveReq, deadlineBudgetMs(req.headers, resolveAt));
        try {
          return resolver.resolveHttp(resolveReq, deadlineBudgetMs(req.headers, resolveAt));
        } finally {
          const finishedAt = host.now();
          const { readMs, reads, writeMs, writes } = cache.timing;
          const handler = `Music resolve handler ${finishedAt - startedAt} ms, settings ${settingsReadyAt - startedAt} ms, ` +
            `setup ${handlerReadyAt - settingsReadyAt} ms, migration ${resolveAt - handlerReadyAt} ms, ` +
            `resolver ${finishedAt - resolveAt} ms, KV reads ${readMs} ms in ${reads} calls, KV writes ${writeMs} ms in ${writes} calls.`;
          host.log("info", [...resolver.resolveTrace, handler].join(" "));
        }
      }

      if (path === "/ether/v1/setup/test-scene-ftp-search") {
        const input = body.query ?? body.fields?.sceneFtpSearchQuery ??
          (queryParam(req, "q") || rawSettings.sceneFtpSearchQuery);
        const scope = body.scope ?? body.fields?.sceneFtpSearchScope ??
          (queryParam(req, "scope") || rawSettings.sceneFtpSearchScope);
        return { status: 200, body: webdav.testSearch(
          typeof input === "string" ? input : "", deadlineBudgetMs(req.headers, host.now()),
          typeof scope === "string" ? scope : "",
        ) };
      }

      if (path === "/ether/action/scene-ftp-status" || path === "/ether/v1/setup/test-scene-ftp") {
        const feed = webdav.feedStatus();
        const signIn = webdav.lastSignIn();
        if (feed) return { status: 200, body: { ok: false, ...feed, signIn } };
        const status = webdav.connectionStatus() ?? signIn?.sessionStatus ?? null;
        const ok = signIn?.confirmed === true || status === 200 || status === 207;
        return { status: 200, body: {
          ok,
          status,
          signIn,
          message: webdav.signInStatusText() ?? (ok ? "Connected to Scene-FTP" : "Play a track to check your Scene-FTP connection."),
        } };
      }

      // 7. Async album resolution job (deduplicated by Ether resolver pool)
      if (path === "/ether/job/resolve-album") {
        const resolveReq = body as KindResolveRequest;
        return { status: 200, body: resolver.runAlbumResolveJob(resolveReq) };
      }

      // 8. Candidate matcher
      if (path === "/ether/v1/kinds/music/match") {
        const matchReq = body as KindMatchRequest;
        return { status: 200, body: resolver.matchCandidates(matchReq) };
      }

      // Playlist import: read a link; find items for imported tracks
      if (path === "/ether/v1/kinds/music/import") {
        const res = catalog.importLink(String(body?.url || ""));
        return { status: res.status, body: res.body ?? { error: "unsupported link" } };
      }
      if (path === "/ether/v1/kinds/music/identify") {
        return { status: 200, body: catalog.identify(body || {}) };
      }

      // 9. Related items: similar artists and radio continuation
      if (path === "/ether/v1/kinds/music/related") {
        return { status: 200, body: catalog.related(body) };
      }

      // 10. Synced & plain lyrics via LRCLIB (forward-compatible route)
      if (path === "/ether/v1/kinds/music/lyrics") {
        const item = body.item || {};
        const hints = item.hints || {};
        const res = lrc.getLyrics({
          artistName: String(body.artistName || hints.artistName || item.fields?.artistName || ""),
          trackTitle: String(body.trackTitle || item.title || ""),
          albumTitle: String(body.albumTitle || hints.albumTitle || item.fields?.albumTitle || ""),
          durationSec: Number(body.durationSec || hints.durationSec || item.fields?.duration || 0),
        });
        if (!res) {
          return { status: 404, body: { error: { code: "not_found", message: "No lyrics found." } } };
        }
        return { status: 200, body: res };
      }

      return {
        status: 404,
        body: { error: { code: "not_found", message: `Unknown route: ${path}` } },
      };
    } catch (err) {
      if (err instanceof RateLimitError) {
        return {
          status: 429,
          headers: { "Retry-After": String(err.retryAfterSeconds) },
          body: {
            error: "rate_limited",
            message: err.message,
            retryAfterSeconds: err.retryAfterSeconds,
          },
        };
      }
      throw err;
    }
  };
}

export const handle = createHandler();

// Register hosted QuickJS entry point.
(globalThis as any).handle = handle;
