# Music (`ether.music`)

Ether content plugin for a full music library. It covers artists, albums and tracks, with Deezer and MusicBrainz metadata, cover art, charts, genres, eras and new releases. Concerts appear on artist pages. Playback is album-first through your own Usenet, torrent and debrid sources, with FLAC preferred, and lyrics where available.

Install it from **Plugins › Marketplace** in Ether.

## Artist backgrounds

Connect TheAudioDB in the Music settings and enter the private key from your
paid [TheAudioDB account](https://www.theaudiodb.com/). Artist backgrounds are
provided by TheAudioDB and loaded when you open an artist or album, or select a
song to play in Plex.

## Scene-FTP

In **Integrations › Scene-FTP**, enter your **Username** and **Password**. **Connections** defaults to 2, the free account limit.

Music searches for candidate releases and checks each matching folder individually. It uses only files listed by Scene-FTP for that folder. If it cannot find a matching file, playback uses your other sources.

## Qobuz

Sign in with your Qobuz subscription to play in lossless and hi-res. Anything Qobuz cannot play goes through your other sources.

In Ether 0.3.33 or later, open **Integrations › Qobuz**. Use a sign-in token if you sign in with Google or Apple. Sign in at [play.qobuz.com](https://play.qobuz.com), open your browser's developer tools, and reload with the **Network** tab open. Open a Qobuz API request and copy the value of **X-User-Auth-Token** from **Request Headers** into the integration. Keep the token private. If Ether shows **Needs attention** and the connection test fails, sign in again and paste a fresh token.

If you have a Qobuz password, you can enter your email and password in the same settings. Music uses the sign-in token when you enter one. Choose **Best available**, **CD quality**, or **MP3** in the Qobuz integration settings.

## Releasing

1. Bump `version` in `manifest.json`. Set `MIN_ETHER` to the oldest Ether release the new version needs. Optionally add a `## <version>` section to `CHANGELOG.md`.
2. Commit, then tag it: `git tag v<version> && git push origin v<version>`.
3. CI checks, tests and packs the plugin, and attaches `<id>-<version>.etherpkg` to a GitHub release.
4. The [ether-plugins](https://github.com/braedonsaunders/ether-plugins) marketplace picks up the release within the hour and opens a PR adding the version. Merge it, and Ether offers the update to every server that has the plugin installed.
