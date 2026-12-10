import test from "node:test";
import assert from "node:assert/strict";
import type { HostEnv } from "./types.ts";
import { readSettings } from "./kv.ts";

const env = { settings: { get: () => ({}) } } as unknown as HostEnv;

test("albums are searched in Audio/Other and Audio/Foreign by default", () => {
  assert.equal(readSettings(env, {}).newznabCategories, "3000,3010,3040,3050,3060");
  // The previous default, as settings saved before this change hold it, moves with the default.
  assert.equal(readSettings(env, { newznabCategories: "3000,3010,3040" }).newznabCategories, "3000,3010,3040,3050,3060");
  assert.equal(readSettings(env, { newznabCategories: " 3000, 3010, 3040 " }).newznabCategories, "3000,3010,3040,3050,3060");
});

test("categories the owner chose are kept", () => {
  assert.equal(readSettings(env, { newznabCategories: "3040" }).newznabCategories, "3040");
  assert.equal(readSettings(env, { newznabCategories: "3000,3040,3060" }).newznabCategories, "3000,3040,3060");
});
