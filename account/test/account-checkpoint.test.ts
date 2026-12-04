import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { SPlayerOperationMetadata, SPlayerVaultSnapshot } from "../../src/types/account";
import {
  createAccountCheckpoint,
  getAccountCheckpointBaseline,
  restoreAccountCheckpoint,
} from "../../src/utils/accountCheckpoint";
import { encryptSPlayerOperation, encryptVault } from "../../src/utils/accountCrypto";
import {
  applySPlayerOperations,
  createBaselineVersionTable,
  diffVaultSnapshots,
} from "../../src/utils/accountSync";

const key = new Uint8Array(32).fill(7);
const accountId = "account-a";
const baselineIdentity = "baseline-vault-digest";
const snapshot = (): SPlayerVaultSnapshot => ({
  schemaVersion: 1,
  data: {
    userLikeData: { songs: [], playlists: [], artists: [], albums: [], mvs: [], djs: [] },
    likeSongsList: { detail: { id: 0, name: "private-liked-name", count: 0 }, data: [] },
    historyList: [],
    playList: [],
    originalPlayList: [],
  },
  local: { localPlaylists: [], playlistSongs: [] },
  preferences: {
    schemaVersion: 1,
    setting: { privateSetting: "private-setting-value" },
    status: {},
    shortcut: { playNext: "KeyN" },
  },
});
const persisted = <T>(value: T): T => JSON.parse(JSON.stringify(value));

// Produce an authenticated but malformed record to exercise validation after decrypt.
const malformedRecord = async (value: unknown) => {
  const encrypted = await encryptSPlayerOperation(
    accountId,
    {
      schemaVersion: 1,
      mutations: [
        { collection: "setting", entityId: "SPLAYER_ACCOUNT_CHECKPOINT_V1", action: "put", value },
      ],
    },
    {
      operationId: "SPLAYER_ACCOUNT_CHECKPOINT_V1",
      deviceId: baselineIdentity,
      deviceSeq: 0,
      baseCursor: 5,
    },
    key,
  );
  return {
    schemaVersion: 1,
    accountId,
    baselineIdentity,
    cursor: 5,
    vault: { schemaVersion: 1, nonce: encrypted.nonce, ciphertext: encrypted.ciphertext },
  };
};

test("checkpoint encrypts the entire snapshot/version state and survives local serialization", async () => {
  const source = snapshot();
  const versions = createBaselineVersionTable(source, 5);
  const record = await createAccountCheckpoint(
    accountId,
    baselineIdentity,
    source,
    versions,
    5,
    key,
  );
  assert.deepEqual(Object.keys(record).sort(), [
    "accountId",
    "baselineIdentity",
    "cursor",
    "schemaVersion",
    "vault",
  ]);
  assert.doesNotMatch(
    JSON.stringify(record),
    /private-liked-name|private-setting-value|privateSetting|operationId|versions|snapshot/u,
  );
  assert.deepEqual(
    await restoreAccountCheckpoint(persisted(record), accountId, baselineIdentity, 5, key),
    persisted({ snapshot: source, versions, cursor: 5 }),
  );
  const again = await createAccountCheckpoint(
    accountId,
    baselineIdentity,
    source,
    versions,
    5,
    key,
  );
  assert.notEqual(record.vault.nonce, again.vault.nonce);
  assert.notEqual(record.vault.ciphertext, again.vault.ciphertext);
  const zero = await createAccountCheckpoint(accountId, baselineIdentity, source, {}, 0, key);
  assert.equal(
    (await restoreAccountCheckpoint(zero, accountId, baselineIdentity, 0, key))?.cursor,
    0,
  );
});

test("checkpoint authenticates account, baseline and cursor and rejects wrong keys or tampering", async () => {
  const record = await createAccountCheckpoint(accountId, baselineIdentity, snapshot(), {}, 5, key);
  assert.equal(
    await restoreAccountCheckpoint(record, "account-b", baselineIdentity, 10, key),
    null,
  );
  assert.equal(await restoreAccountCheckpoint(record, accountId, "new-baseline", 10, key), null);
  assert.equal(
    await restoreAccountCheckpoint(
      record,
      accountId,
      baselineIdentity,
      10,
      new Uint8Array(32).fill(8),
    ),
    null,
  );
  for (const changed of [
    { ...record, accountId: "account-b" },
    { ...record, baselineIdentity: "new-baseline" },
    { ...record, cursor: 6 },
    { ...record, schemaVersion: 2 },
    { ...record, vault: { ...record.vault, schemaVersion: 2 } },
    {
      ...record,
      vault: {
        ...record.vault,
        ciphertext: `${record.vault.ciphertext.slice(0, -1)}${record.vault.ciphertext.endsWith("A") ? "B" : "A"}`,
      },
    },
    {
      ...record,
      vault: {
        ...record.vault,
        nonce: `${record.vault.nonce.slice(0, -1)}${record.vault.nonce.endsWith("A") ? "B" : "A"}`,
      },
    },
    { ...record, vault: { ...record.vault, ciphertext: "not valid base64!" } },
  ]) {
    assert.equal(
      await restoreAccountCheckpoint(changed, changed.accountId, changed.baselineIdentity, 10, key),
      null,
    );
  }
});

test("checkpoint rejects invalid cursors and missing required structure, including authenticated payloads", async () => {
  const record = await createAccountCheckpoint(accountId, baselineIdentity, snapshot(), {}, 5, key);
  for (const cursor of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "5", undefined]) {
    assert.equal(
      await restoreAccountCheckpoint({ ...record, cursor }, accountId, baselineIdentity, 10, key),
      null,
    );
    assert.equal(
      await restoreAccountCheckpoint(record, accountId, baselineIdentity, cursor as number, key),
      null,
    );
  }
  assert.equal(await restoreAccountCheckpoint(record, accountId, baselineIdentity, 4, key), null);
  for (const bad of [null, {}, { ...record, vault: null }]) {
    assert.equal(await restoreAccountCheckpoint(bad, accountId, baselineIdentity, 10, key), null);
  }
  const validState = { snapshot: snapshot(), versions: {}, cursor: 5 };
  for (const state of [
    { ...validState, cursor: 4 },
    { ...validState, versions: [] },
    { ...validState, versions: { broken: {} } },
    { ...validState, snapshot: { schemaVersion: 1, data: {}, local: {} } },
    { ...validState, snapshot: { ...snapshot(), schemaVersion: 2 } },
    { ...validState, snapshot: { ...snapshot(), preferences: { schemaVersion: 2 } } },
    {
      ...validState,
      snapshot: { ...snapshot(), local: { localPlaylists: [{}], playlistSongs: [] } },
    },
  ]) {
    assert.equal(
      await restoreAccountCheckpoint(
        await malformedRecord(state),
        accountId,
        baselineIdentity,
        10,
        key,
      ),
      null,
    );
  }
  await assert.rejects(() =>
    createAccountCheckpoint(accountId, baselineIdentity, snapshot(), {}, -1, key),
  );
  const versions = createBaselineVersionTable(snapshot(), 6);
  assert.equal(
    await restoreAccountCheckpoint(
      await malformedRecord({ ...validState, versions }),
      accountId,
      baselineIdentity,
      10,
      key,
    ),
    null,
  );
});

test("baseline identity hashes revision and all encrypted vault fields with WebCrypto and fallback", async () => {
  const vault = await encryptVault(snapshot(), key);
  const expected = createHash("sha256")
    .update(
      JSON.stringify([
        "SPLAYER_ACCOUNT_CHECKPOINT_V1:BASELINE",
        1,
        vault.schemaVersion,
        vault.nonce,
        vault.ciphertext,
      ]),
    )
    .digest("hex");
  assert.equal(await getAccountCheckpointBaseline(vault, 1), expected);
  for (const [changed, revision] of [
    [vault, 2],
    [{ ...vault, schemaVersion: 2 }, 1],
    [{ ...vault, nonce: `${vault.nonce}A` }, 1],
    [{ ...vault, ciphertext: `${vault.ciphertext}A` }, 1],
  ] as const) {
    assert.notEqual(await getAccountCheckpointBaseline(changed, revision), expected);
  }
  const original = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: {} });
  try {
    assert.equal(await getAccountCheckpointBaseline(vault, 1), expected);
  } finally {
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: original });
  }
});

test("restored optimistic checkpoints replay the entire current outbox idempotently and resume remote replay", async () => {
  const source = snapshot();
  const metadata = (sequence: number): SPlayerOperationMetadata => ({
    operationId: `private-operation-${sequence}`,
    deviceId: "device-a",
    deviceSeq: sequence,
    baseCursor: 5,
  });
  const first = structuredClone(source);
  first.preferences!.setting.themeMode = "dark";
  const second = structuredClone(first);
  second.preferences!.status.pureLyricMode = true;
  const pending = [
    {
      metadata: metadata(1),
      payload: { schemaVersion: 1 as const, mutations: diffVaultSnapshots(source, first) },
    },
    {
      metadata: metadata(2),
      payload: { schemaVersion: 1 as const, mutations: diffVaultSnapshots(first, second) },
    },
  ];
  const optimistic = applySPlayerOperations(source, createBaselineVersionTable(source, 5), [
    pending[0],
  ]);
  const record = await createAccountCheckpoint(
    accountId,
    baselineIdentity,
    optimistic.snapshot,
    optimistic.versions,
    5,
    key,
  );
  const restored = await restoreAccountCheckpoint(
    persisted(record),
    accountId,
    baselineIdentity,
    7,
    key,
  );
  assert.ok(restored);
  const replayed = applySPlayerOperations(restored.snapshot, restored.versions, pending);
  assert.deepEqual(replayed.snapshot, second);
  assert.deepEqual(applySPlayerOperations(replayed.snapshot, replayed.versions, pending), replayed);
  const confirmed = applySPlayerOperations(
    replayed.snapshot,
    replayed.versions,
    pending.map((operation, index) => ({ ...operation, cursor: 6 + index })),
  );
  assert.deepEqual(confirmed.snapshot, second);
  assert.equal(
    Object.values(confirmed.versions).find(
      (version) => version.operationId === metadata(1).operationId,
    )?.cursor,
    6,
  );
  assert.equal(
    Object.values(confirmed.versions).find(
      (version) => version.operationId === metadata(2).operationId,
    )?.cursor,
    7,
  );
});

test("checkpoint AES-GCM interoperates between raw fallback keys and WebCrypto keys", async () => {
  const webKey = await crypto.subtle.importKey("raw", key, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  const rawRecord = await createAccountCheckpoint(
    accountId,
    baselineIdentity,
    snapshot(),
    {},
    5,
    key,
  );
  assert.ok(await restoreAccountCheckpoint(rawRecord, accountId, baselineIdentity, 5, webKey));
  const webRecord = await createAccountCheckpoint(
    accountId,
    baselineIdentity,
    snapshot(),
    {},
    5,
    webKey,
  );
  assert.ok(await restoreAccountCheckpoint(webRecord, accountId, baselineIdentity, 5, key));
});
