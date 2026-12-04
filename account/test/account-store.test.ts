import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createPinia, setActivePinia } from "pinia";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import * as cryptoFunctions from "../../src/utils/accountCrypto.ts";
import {
  createAccountCheckpoint,
  getAccountCheckpointBaseline,
} from "../../src/utils/accountCheckpoint.ts";
import { createBaselineVersionTable } from "../../src/utils/accountSync.ts";

const clone = <T>(value: T): T => structuredClone(value);
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const emptySnapshot = () => ({
  schemaVersion: 1 as const,
  data: {
    userLikeData: { songs: [], playlists: [], artists: [], albums: [], mvs: [], djs: [] },
    likeSongsList: { detail: { id: 0, name: "liked" }, data: [] },
    historyList: [],
    playList: [],
    originalPlayList: [],
  },
  local: { localPlaylists: [], playlistSongs: [] },
  preferences: {
    schemaVersion: 1 as const,
    setting: { theme: "baseline" },
    status: {},
    shortcut: {},
  },
});

// Bundle the actual store and sync/checkpoint/scheduler implementations in memory.
// Only browser stores, API, key access and persistence boundaries are substituted.
async function harness(checkpoint?: unknown, headCursor = 0) {
  const baseline = emptySnapshot();
  const vault = { schemaVersion: 1, nonce: "baseline", ciphertext: "baseline" };
  const key = new Uint8Array(32).fill(7);
  const setting = { $state: clone(baseline.preferences.setting) };
  const status = { $state: {} };
  const shortcut = { $state: {} };
  let data = clone(baseline.data);
  let local = clone(baseline.local);
  let sequence = 0;
  const state: any = { outbox: [], pullCursor: 0, versions: {}, checkpoint };
  const server: any[] = [];
  const pulls: number[] = [];
  let encryptGate: ReturnType<typeof deferred> | undefined;
  let persistGate: ReturnType<typeof deferred> | undefined;
  let entered: ReturnType<typeof deferred> | undefined;
  const exports: Record<string, any> = {
    useDataStore: () => ({
      exportAccountSnapshot: () => clone(data),
      applyAccountSnapshot: async (next: any) => {
        data = clone(next);
      },
    }),
    useLocalStore: () => ({
      exportAccountSnapshot: () => clone(local),
      applyAccountSnapshot: async (next: any) => {
        local = clone(next);
      },
    }),
    LOCAL_ACCOUNT_CHANGED_EVENT: "local-account-test",
    useSettingStore: () => setting,
    useStatusStore: () => status,
    useShortcutStore: () => shortcut,
    createDefaultSettingState: () => ({}),
    createDefaultStatusState: () => ({}),
    createDefaultShortcutState: () => ({}),
    exportPreferencesSnapshot: (a: any, b: any, c: any) =>
      clone({ schemaVersion: 1, setting: a, status: b, shortcut: c }),
    createDefaultPreferencesSnapshot: (a: any, b: any, c: any) =>
      clone({ schemaVersion: 1, setting: a, status: b, shortcut: c }),
    applyPreferencesSnapshot: (next: any) => {
      setting.$state = clone(next.setting);
    },
    isNativeAndroid: false,
    sPlayerAccountKeyPlugin: {},
    getWebAccountDeviceKey: async () => "unused",
    saveWebAccountDeviceKey: async () => {},
    deleteWebAccountDeviceKey: async () => {},
    getActiveAccountScope: async () => "guest",
    getGuestSnapshot: async () => null,
    getAccountDraft: async () => null,
    getPendingRegistration: async () => null,
    saveGuestSnapshot: async () => {},
    setGuestScopeActive: async () => {},
    setAccountScopeActive: async () => {},
    getAccountSyncState: async () => clone(state),
    getOrCreateAccountDeviceId: async () => "test-device",
    reserveAccountDeviceSequence: async () => ++sequence,
    appendAccountSyncOutbox: async (_id: any, operation: any, versions: any) => {
      if (persistGate) {
        const gate = persistGate;
        persistGate = undefined;
        entered!.resolve();
        await gate.promise;
      }
      state.outbox.push(clone(operation));
      state.versions = clone(versions);
    },
    commitAccountSyncProgress: async (
      _id: any,
      cursor: number,
      versions: any,
      acknowledged: string[],
      nextCheckpoint: any,
    ) => {
      state.pullCursor = cursor;
      state.versions = clone(versions);
      state.outbox = state.outbox.filter((op: any) => !acknowledged.includes(op.operationId));
      if (nextCheckpoint) state.checkpoint = clone(nextCheckpoint);
    },
    getSPlayerSession: async () => ({
      user: { id: 1, username: "fixture" },
      revision: 1,
      encryption: {},
      vault,
    }),
    loginSPlayerAccount: async () => ({
      user: { id: 1, username: "fixture" },
      revision: 1,
      encryption: {},
      vault,
    }),
    getSPlayerSyncInfo: async () => ({
      sync: {
        mode: "operations",
        headCursor: Math.max(headCursor, server.length),
        limits: { maxBatchOperations: 50, maxPullOperations: 100 },
      },
    }),
    pullSPlayerOperations: async ({ after }: any) => {
      pulls.push(after);
      const operations = server.filter((op) => op.cursor > after);
      return {
        operations: clone(operations),
        nextCursor: operations.at(-1)?.cursor ?? after,
        headCursor: Math.max(headCursor, server.length),
        hasMore: false,
      };
    },
    appendSPlayerOperations: async ({ operations }: any) => {
      const accepted = operations.map((operation: any) => {
        let stored = server.find((op) => op.operationId === operation.operationId);
        if (!stored) {
          stored = { ...clone(operation), cursor: server.length + 1 };
          server.push(stored);
        }
        return { operationId: operation.operationId, cursor: stored.cursor };
      });
      return { operations: accepted, headCursor: server.length };
    },
    getSPlayerApiErrorMessage: () => undefined,
    ...cryptoFunctions,
    deriveAuthenticationSecret: async () => "fixture-auth",
    unlockVaultWithPassword: async () => key,
    deserializeAccountCryptoKey: async () => key,
    decryptVault: async () => clone(baseline),
    encryptSPlayerOperation: async (
      ...args: Parameters<typeof cryptoFunctions.encryptSPlayerOperation>
    ) => {
      if (encryptGate && args[1].mutations[0]?.entityId !== "SPLAYER_ACCOUNT_CHECKPOINT_V1") {
        const gate = encryptGate;
        encryptGate = undefined;
        entered!.resolve();
        await gate.promise;
      }
      return cryptoFunctions.encryptSPlayerOperation(...args);
    },
  };
  const scopeNames = [
    "clearAccountDraft",
    "initializeAccountSyncState",
    "saveAccountDraft",
    "savePendingRegistration",
    "clearPendingRegistration",
  ];
  for (const name of scopeNames) exports[name] = async () => {};
  const apiNames = [
    "changeSPlayerPassword",
    "getSPlayerVault",
    "logoutSPlayerAccount",
    "migrateSPlayerSync",
    "registerSPlayerAccount",
  ];
  for (const name of apiNames)
    exports[name] = async () => {
      throw new Error(`Unexpected ${name}`);
    };
  const token = `__accountStoreTest${Math.random().toString(36).slice(2)}`;
  (globalThis as any)[token] = exports;
  const stubPaths =
    /(?:^@\/(?:api\/splayerAccount|platform\/android\/accountKeyPlugin|stores\/(?:data|local|setting|shortcut|status)|utils\/(?:accountDeviceKey|accountScope|accountPreferences|env))$)|(?:accountCrypto$)/;
  const result = await build({
    entryPoints: [resolve("src/stores/account.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    packages: "external",
    banner: { js: 'import { ref, nextTick } from "vue";' },
    plugins: [
      {
        name: "account-store-boundaries",
        setup(builder) {
          builder.onResolve({ filter: stubPaths }, () => ({
            path: "boundaries",
            namespace: "account-test",
          }));
          builder.onLoad({ filter: /.*/, namespace: "account-test" }, () => ({
            contents:
              `const h=globalThis[${JSON.stringify(token)}];\n` +
              Object.keys(exports)
                .map((name) => `export const ${name}=h.${name};`)
                .join("\n"),
            loader: "js",
          }));
          builder.onResolve({ filter: /^@\/utils\// }, ({ path }) => ({
            path: resolve("src", path.slice(2) + ".ts"),
          }));
        },
      },
    ],
  });
  // File URL anchors package resolution without creating any generated files.
  const moduleUrl = pathToFileURL(resolve(`account/test/.account-store-${token}.mjs`)).href;
  const { registerHooks } = await import("node:module");
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === moduleUrl) return { url: moduleUrl, shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === moduleUrl)
        return { format: "module", source: result.outputFiles[0].text, shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  let useAccountStore: any;
  try {
    ({ useAccountStore } = await import(moduleUrl));
  } finally {
    hooks.deregister();
  }
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalEventSource = globalThis.EventSource;
  (globalThis as any).window = new EventTarget();
  (globalThis as any).document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  (globalThis as any).EventSource = class {
    close() {}
    addEventListener() {}
  };
  setActivePinia(createPinia());
  const store = useAccountStore();
  return {
    store,
    setting,
    state,
    pulls,
    baseline,
    vault,
    key,
    pauseNextStage(boundary: "encryption" | "persistence") {
      const gate = deferred();
      entered = deferred();
      if (boundary === "encryption") encryptGate = gate;
      else persistGate = gate;
      return { entered: entered.promise, release: gate.resolve };
    },
    dispose() {
      store.disposeSyncLifecycle();
      delete (globalThis as any)[token];
      (globalThis as any).window = originalWindow;
      (globalThis as any).document = originalDocument;
      (globalThis as any).EventSource = originalEventSource;
    },
  };
}

for (const boundary of ["encryption", "persistence"] as const) {
  test(`account store keeps edits made during async ${boundary} when its earlier operation is echoed`, async () => {
    const h = await harness();
    try {
      await h.store.login("fixture", "synthetic-password");
      h.setting.$state.theme = "first-edit";
      const pause = h.pauseNextStage(boundary);
      const syncing = h.store.syncNow();
      await pause.entered;
      h.setting.$state.theme = "second-edit";
      h.store.scheduleSync();
      pause.release();
      await syncing;
      assert.equal(
        h.setting.$state.theme,
        "second-edit",
        "old own echo must not overwrite newer input",
      );
      assert.equal(h.state.outbox.length, 1, "newer edit remains durably queued after first echo");
      await h.store.syncNow();
      assert.equal(h.setting.$state.theme, "second-edit");
      assert.equal(h.state.outbox.length, 0);
      assert.equal(h.store.syncStatus, "synced");
    } finally {
      h.dispose();
    }
  });
}

test("actual restoreSession resumes checkpoint cursor and applies its snapshot", async () => {
  const baseline = emptySnapshot();
  const snapshot = clone(baseline);
  snapshot.preferences.setting.theme = "checkpoint-theme";
  const vault = { schemaVersion: 1, nonce: "baseline", ciphertext: "baseline" };
  const key = new Uint8Array(32).fill(7);
  const checkpoint = await createAccountCheckpoint(
    1,
    await getAccountCheckpointBaseline(vault, 1),
    snapshot as any,
    createBaselineVersionTable(snapshot as any, 7),
    7,
    key,
  );
  const h = await harness(checkpoint, 7);
  try {
    await h.store.restoreSession();
    assert.equal(h.store.status, "authenticated");
    assert.deepEqual(h.pulls, [7], "startup must request only the tail, not replay from zero");
    assert.equal(h.setting.$state.theme, "checkpoint-theme");
    assert.equal(h.state.pullCursor, 7);
  } finally {
    h.dispose();
  }
});
