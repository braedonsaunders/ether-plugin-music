import test from "node:test";
import assert from "node:assert/strict";
import { classifyReleaseQuality, preScoreAlbumCandidate } from "./resolver.ts";

const album = { artistName: "Pink Floyd", title: "Meddle", year: 1971, releaseType: "album" as const, durationSec: 2800 };
const candidate = (title: string, size: number) => ({ title, cached: true, infoHash: "abc", size });

test("hi-res FLAC whose name states no format is not rejected as too big", () => {
  // About 3,000 kbps: 24-bit/96 kHz FLAC, over 9 times what an MP3 album would weigh.
  const size = 1_050_000_000;
  assert.equal(preScoreAlbumCandidate(candidate("Pink Floyd - Meddle (1971) [24B-96kHz]", size), album, "flac_preferred").accepted, true);
  assert.equal(preScoreAlbumCandidate(candidate("Pink.Floyd-Meddle-WEB-1971-GRP", size), album, "flac_preferred").accepted, true);
});

test("a release named as MP3 at that size is still rejected", () => {
  const size = 1_050_000_000;
  const res = preScoreAlbumCandidate(candidate("Pink Floyd - Meddle (1971) [MP3 320]", size), album, "flac_preferred");
  assert.equal(res.accepted, false);
  assert.deepEqual(res.reasons, ["size outside plausible album range"]);
});

test("320kbps in a release name is read as 320", () => {
  const q = classifyReleaseQuality("Pink Floyd - Meddle (1971) [MP3 320kbps]");
  assert.equal(q.tier, "lossy_high");
  assert.equal(q.label, "MP3 320");
  assert.equal(classifyReleaseQuality("Pink Floyd - Meddle (1971) [MP3 320k]").tier, "lossy_high");
});

test("a 24B sample-rate tag identifies verified FLAC as hi-res", () => {
  const files = [{ path: "01 Echoes.flac", size: 40_000_000, index: 1 }];
  assert.equal(classifyReleaseQuality("Pink Floyd - Meddle [24B-96kHz]", files).tier, "flac24");
});
