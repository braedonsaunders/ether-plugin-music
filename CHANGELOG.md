# Changelog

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
