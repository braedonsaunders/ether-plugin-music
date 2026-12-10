import test from "node:test";
import assert from "node:assert/strict";
import { preScoreAlbumCandidate } from "./resolver.ts";
import { seriesNumbers } from "./normalize.ts";

const albumOf = (artistName: string, title: string) => ({ artistName, title, year: 2006, releaseType: "album" as const, durationSec: 3600 });
const candidate = (title: string) => ({ title, cached: true, infoHash: "abc", size: 400_000_000 });
const accepted = (title: string, album: ReturnType<typeof albumOf>) => preScoreAlbumCandidate(candidate(title), album, "flac_preferred").accepted;

test("volume and part numbers are read from titles", () => {
  assert.deepEqual([...(seriesNumbers("Musique Vol. 1").get("volume") || [])], [1]);
  assert.deepEqual([...(seriesNumbers("The Saga, Part II").get("part") || [])], [2]);
  assert.deepEqual(seriesNumbers("Artist-Album-EP-2021-GRP").size, 0);
  assert.deepEqual(seriesNumbers("Discovery").size, 0);
});

test("another volume of a series is not taken for the one asked for", () => {
  const album = albumOf("Daft Punk", "Musique Vol. 1");
  assert.equal(accepted("Daft Punk - Musique Vol. 2 (2006) [FLAC]", album), false);
  assert.equal(accepted("Daft Punk - Musique Vol 1 (2006) [FLAC]", album), true);
});

test("roman and arabic part numbers are compared as numbers", () => {
  const album = albumOf("The Band", "The Saga Part II");
  assert.equal(accepted("The Band - The Saga Part 2 (2006) [FLAC]", album), true);
  assert.equal(accepted("The Band - The Saga Part III (2006) [FLAC]", album), false);
});

test("a matching volume cannot hide a different part, and mixed volumes are rejected", () => {
  const album = albumOf("The Band", "The Saga Vol. 1 Part II");
  assert.equal(accepted("The Band - The Saga Vol. 1 Part III [FLAC]", album), false);
  assert.equal(accepted("The Band - The Saga Vol. 1 Vol. 2 Part II [FLAC]", album), false);
  assert.equal(accepted("The Band - The Saga Volume 1 Pt 2 [FLAC]", album), true);
});
