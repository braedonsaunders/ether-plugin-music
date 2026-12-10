import test from "node:test";
import assert from "node:assert/strict";
import type { HostEnv } from "./types.ts";
import { KVCache, isHostFaultOrAbort, isRequestTimeout } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";

const fault = (code: string, message: string) => new Error(`__ETHER_FAULT__${JSON.stringify({ code, message })}`);

function hostEnv(fetch: HostEnv["http"]["fetch"]): HostEnv {
  const kv = new Map<string, string>();
  return {
    now: () => 1_760_000_000_000,
    log: () => {},
    kv: {
      get: (k) => kv.get(k) ?? null,
      put: (k, v) => void kv.set(k, v),
      delete: (k) => void kv.delete(k),
      list: (prefix = "") => [...kv.keys()].filter((k) => k.startsWith(prefix)),
    },
    http: { fetch },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({ candidates: [] }) },
  };
}

test("a single request's timeout is not fatal to the plugin call", () => {
  for (const message of [
    "host call timed out",
    "host call http.fetch exceeded its 1m0s deadline",
    "host call http.fetch exceeded its deadline",
  ]) {
    assert.equal(isRequestTimeout(message), true, message);
    assert.equal(isHostFaultOrAbort(fault("timeout", message)), false, message);
  }
});

test("the plugin call's own deadline and other lifecycle faults stay fatal", () => {
  for (const message of [
    "timed out",
    "call exceeded its 30s deadline for /ether/v1/kinds/music/sync",
    "call exceeded its 12h0m0s deadline",
    "plugin call /ether/job/x timed out after 5m0s",
  ]) {
    assert.equal(isRequestTimeout(message), false, message);
    assert.equal(isHostFaultOrAbort(fault("timeout", message)), true, message);
  }
  assert.equal(isHostFaultOrAbort(fault("deadline_exceeded", "host call timed out")), true);
  assert.equal(isHostFaultOrAbort(fault("governance", "quota")), true);
});

test("a Deezer request that times out degrades like any failed request", () => {
  const env = hostEnv(() => { throw fault("timeout", "host call timed out"); });
  assert.deepEqual(new DeezerClient(env, new KVCache(env)).getGlobalChartArtists(5), []);

  const ended = hostEnv(() => { throw fault("timeout", "call exceeded its 30s deadline for /ether/v1/kinds/music/sync"); });
  assert.throws(() => new DeezerClient(ended, new KVCache(ended)).getGlobalChartArtists(5), /exceeded its 30s deadline/);
});
