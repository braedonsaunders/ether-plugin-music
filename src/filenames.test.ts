import test from "node:test";
import assert from "node:assert/strict";
import type { CanonicalAlbum } from "./types.ts";
import { matchAlbumReleaseFiles } from "./resolver.ts";
import { parseTrackFilename, sharedNamePrefix } from "./normalize.ts";

function discovery(): CanonicalAlbum {
  const tr = (n: number, title: string, durationSec: number) => ({
    id: `tr-${n}`, deezerTrackId: n, title, disc: 1, trackNumber: n, durationSec, explicit: false, artistName: "Daft Punk",
  });
  return {
    id: "al-302127", deezerAlbumId: 302127, artistId: "ar-27", deezerArtistId: 27, artistName: "Daft Punk",
    title: "Discovery", releaseDate: "2001-03-07", year: 2001, releaseType: "album", genres: [], label: "",
    fans: 1, durationSec: 1057, trackCount: 4, discCount: 1, coverXL: "", coverBig: "", curation: [],
    tracks: [tr(1, "One More Time", 320), tr(2, "Aerodynamic", 212), tr(3, "Digital Love", 301), tr(4, "Harder, Better, Faster, Stronger", 224)],
  };
}

const sizes = [36_800_000, 24_400_000, 34_600_000, 25_700_000];
const files = (names: string[]) => names.map((path, i) => ({ index: i + 1, path, size: sizes[i] }));

/** Which file each track got, in track order. */
function matched(names: string[]): Array<string | undefined> {
  const res = matchAlbumReleaseFiles(discovery(), "Daft Punk - Discovery (2001) [FLAC]", files(names), "flac_preferred");
  if (!res.matched) return [];
  return ["tr-1", "tr-2", "tr-3", "tr-4"].map((id) => res.tracks[id]?.file);
}

test("names are read as vinyl sides, untagged numbers, scene names and shared prefixes", () => {
  assert.deepEqual(parseTrackFilename("B2. Money.flac").vinyl, { side: "B", n: 2 });
  assert.equal(parseTrackFilename("B2. Money.flac").titleGuess, "Money");
  const untagged = parseTrackFilename("Audio Track 03.wav");
  assert.equal(untagged.track, 3);
  assert.equal(untagged.untitled, true);
  assert.equal(parseTrackFilename("05-pink_floyd-the_great_gig_in_the_sky-grp.mp3").titleGuess, "the great gig in the sky");
  assert.equal(sharedNamePrefix(["Air - Moon Safari - 01 La femme", "Air - Moon Safari - 02 Sexy Boy"]), "Air - Moon Safari - ");
  assert.equal(sharedNamePrefix(["01 - Air - La femme", "02 - Air - Sexy Boy"]), "");
  assert.equal(sharedNamePrefix(["Air - Moon Safari", "Air - Moon Safari"]), "Air - ");
});

test("a Bandcamp download (Artist - Album - 01 Title) plays every track", () => {
  const names = [
    "Daft Punk - Discovery - 01 One More Time.flac",
    "Daft Punk - Discovery - 02 Aerodynamic.flac",
    "Daft Punk - Discovery - 03 Digital Love.flac",
    "Daft Punk - Discovery - 04 Harder, Better, Faster, Stronger.flac",
  ];
  assert.deepEqual(matched(names), names);
});

test("an untagged rip (Track01, Track02, ...) plays when its count matches the album", () => {
  const names = ["CD/Track01.flac", "CD/Track02.flac", "CD/Track03.flac", "CD/Track04.flac"];
  assert.deepEqual(matched(names), names);
});

test("a vinyl rip (A1, A2, B1, B2) plays in side order", () => {
  const names = ["Discovery/A1 Side One Opener.flac", "Discovery/A2 Aero.flac", "Discovery/B1 Love.flac", "Discovery/B2 Stronger.flac"];
  assert.deepEqual(matched(names), names);
});

test("disc-and-track numbers (101, 102, ...) on a one-disc album play every track", () => {
  const names = ["101 Side One Opener.flac", "102 Aero.flac", "103 Love.flac", "104 Stronger.flac"];
  assert.deepEqual(matched(names), names);
});

test("compact multi-disc filenames map to single-disc catalogue order", () => {
  const artistName = "Fixture Artist";
  const title = "Fixture Album";
  const titles = ["Alpha", "Echo", "Interlude", "Echo"];
  const durations = [180, 130, 240, 310];
  const album = {
    ...discovery(), artistName, title,
    tracks: titles.map((track, i) => ({
      ...discovery().tracks[i], artistName, title: track, durationSec: durations[i],
    })),
  };

  for (const prefixes of [["101", "102", "201", "202"], ["1001", "1002", "2001", "2002"]]) {
    const ordered = prefixes.map((prefix, i) => ({
      index: i, path: `${prefix}_${artistName.replace(/ /g, "_")}-${titles[i]}-grp.mp3`,
      size: durations[i] * 32_000,
    }));
    const shuffled = [ordered[3], ordered[1], ordered[2], ordered[0]];
    const result = matchAlbumReleaseFiles(album, "Fixture_Artist-Fixture_Album-MP3-2001-GRP-FTP", shuffled, "flac_preferred");
    assert.equal(result.matched, true, result.reason);
    assert.deepEqual(album.tracks.map((track) => result.tracks[track.id]?.file), ordered.map((file) => file.path));
  }
});

test("number-only files do not confirm a self-titled album", () => {
  const album = { ...discovery(), title: "Daft Punk" };
  const names = ["Track01.flac", "Track02.flac", "Track03.flac", "Track04.flac"];
  assert.equal(matchAlbumReleaseFiles(album, "Daft Punk - Homework [FLAC]", files(names), "flac_preferred").matched, false);
});

test("a partial folder cannot discard an unknown prefix to invent exact titles", () => {
  const names = ["Live Edit - 01 One More Time.flac", "Live Edit - 02 Aerodynamic.flac", "Live Edit - 03 Digital Love.flac"];
  const result = matchAlbumReleaseFiles(discovery(), "Daft Punk - Discovery [FLAC]", files(names), "flac_preferred", { allowPartial: true });
  assert.equal(result.matched, false);
});

test("a partial folder keeps qualifiers that resemble scene group suffixes", () => {
  const names = ["02-daft_punk-aerodynamic-remix.flac"];
  const result = matchAlbumReleaseFiles(discovery(), "Daft Punk - Discovery [FLAC]", files(names), "flac_preferred", { allowPartial: true });
  assert.equal(result.matched, false);
});

test("shared prefixes can have different separator spacing", () => {
  const names = [
    "Daft Punk - Discovery - 01 One More Time.flac",
    "Daft Punk  -  Discovery - 02 Aerodynamic.flac",
    "Daft Punk - Discovery   -  03 Digital Love.flac",
    "Daft Punk - Discovery - 04 Harder, Better, Faster, Stronger.flac",
  ];
  assert.deepEqual(matched(names), names);
});
