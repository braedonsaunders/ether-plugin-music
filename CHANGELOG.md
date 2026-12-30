# Changelog

## 0.4.15

- An album's record label is shown with its details.
- Search also finds the exact track from an ISRC (for example `GBDUW0000059` or `isrc: GB-DUW-00-00059`) and the exact album from a UPC or EAN barcode, through Deezer.
- MusicBrainz artist, release group, release and recording links find the matching Deezer artist, album or track, by the release barcode or recording ISRC when MusicBrainz has one and otherwise by exact names.
- Last.fm artist, album and track links and Discogs artist links find that exact artist, album or track by name; Apple Music, Bandcamp and Discogs release links search their title words.
- Paste a Deezer artist, album, track or playlist link (with or without a language part such as /en/) or a Music item id into search, and Music finds exactly that item, so Ether adds it to your library and keeps it.
- Tracks and playlists that were never synced now open by id.

## 0.4.14

- On Usenet-only setups, albums can now start when indexers answer slowly, and Music asks them fewer times.
- When the first release is bad, or its file list takes unusually long, Music tries another one alongside it or two at a time.

## 0.4.13

- Play the original album tracks from verified deluxe and reissue releases when the exact edition is unavailable. Bonus files, duplicate tracks, live takes and demos are left out of the studio track list.
- Keep searching when a release name matches but its files fail verification.
- Recover missing ISRCs from Deezer or MusicBrainz so the same recording can be found on singles, EPs and compilations, even when the album search is inconclusive.

Thanks to cr1spyduck8248 for reporting the issue and sharing the playback details.

## 0.4.12

Thanks to machetie for these fixes.

- When another source also has the track, Music offers that copy second, so if the first copy fails Ether tries a different source next.
- When Ether declines a search for now, Music keeps preparing the track instead of saying it was not found.
- Cover albums by the artist you asked for, like "X Sings The Beatles", are no longer picked in place of the real album.
- A plugin folder that holds only some of an album's tracks still plays the tracks it names.
- A Usenet check that had to be put off now finishes in the next pass instead of being dropped.

## 0.4.11

- Scene-FTP starts tracks faster. A track you have played before starts in about a second, and a new album no longer waits on slow file matching.
- Scene-FTP prefers lossless: Music plays a FLAC release whenever one has the track.
- New releases shows only albums that are out now, with real cover art, title and artist.
- Music removes the old "New Release" tag from your library, so nothing can bring back unreleased or blank albums.

## 0.4.10

- Fix Scene-FTP search so Music can find and play matching releases.
- Remove folder indexing. Music checks only the release folders it needs.
- Give a plain reason in History when Scene-FTP is skipped.
- Add a Test Scene-FTP search button in settings.

## 0.4.9

- Scene-FTP retries a temporary search failure after a second, then waits up to five minutes between attempts if the site is still down. Music can still play from folders it already knows about. Check the integration for the next retry time.
- Match releases split across discs even when the music catalogue lists the tracks on one disc.
- Keep Qobuz ahead of release searches when it is next in the playback order and Scene-FTP is unavailable.
- Show plain labels for audio quality options and simplify the Scene-FTP settings.

## 0.4.8

- Choose which playback sources Music uses and the order it tries them.
- Load opened music pages in smaller batches so slow catalogue responses do not stall the whole page.

## 0.4.7

- Scene-FTP: play music from your Scene-FTP account first, with a daily name index

## 0.4.1

- The Qobuz connection test waits long enough to download the Qobuz web player, and says which step failed.
- Qobuz player details are kept for 30 days and refreshed in the background, so playback never waits for them.
- Needs Ether 0.3.33 or later, which shows the Qobuz settings with their labels.

## 0.4.0

- Play tracks and albums from Qobuz with a Qobuz subscription. Connect in Integrations using a sign-in token or your Qobuz email and password.
- Choose best available sound quality, CD-quality FLAC or MP3. Music tries your other sources when Qobuz cannot play a track.
