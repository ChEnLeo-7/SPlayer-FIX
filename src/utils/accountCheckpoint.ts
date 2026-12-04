import type {
  EncryptedVault,
  SPlayerOperationMetadata,
  SPlayerVaultSnapshot,
  SPlayerVersionTable,
} from "@/types/account";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  decryptSPlayerOperation,
  encryptSPlayerOperation,
  type AccountCryptoKey,
} from "./accountCrypto";

export interface AccountCheckpointRecord {
  schemaVersion: 1;
  accountId: string;
  baselineIdentity: string;
  cursor: number;
  vault: EncryptedVault;
}

export interface AccountCheckpointState {
  snapshot: SPlayerVaultSnapshot;
  versions: SPlayerVersionTable;
  cursor: number;
}

const CHECKPOINT_DOMAIN = "SPLAYER_ACCOUNT_CHECKPOINT_V1";
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isCursor = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isIdentity = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/** Changing either the baseline vault or its revision invalidates previous checkpoints. */
export const getAccountCheckpointBaseline = async (
  vault: EncryptedVault,
  revision: number,
): Promise<string> => {
  const bytes = new TextEncoder().encode(
    JSON.stringify([
      `${CHECKPOINT_DOMAIN}:BASELINE`,
      revision,
      vault.schemaVersion,
      vault.nonce,
      vault.ciphertext,
    ]),
  );
  const digest = globalThis.crypto?.subtle
    ? new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
    : sha256(bytes);
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const checkpointMetadata = (
  baselineIdentity: string,
  cursor: number,
): SPlayerOperationMetadata => ({
  // These constants separate checkpoints from ordinary sync operations. All variable
  // cleartext routing fields are authenticated by the operation encryption's AAD.
  operationId: CHECKPOINT_DOMAIN,
  deviceId: baselineIdentity,
  deviceSeq: 0,
  baseCursor: cursor,
});

const isSnapshot = (value: unknown): value is SPlayerVaultSnapshot => {
  if (!isRecord(value) || value.schemaVersion !== 1) return false;
  const { data, local, preferences } = value;
  if (!isRecord(data) || !isRecord(local)) return false;
  if (!isRecord(data.userLikeData) || !isRecord(data.likeSongsList)) return false;
  const userLikeData = data.userLikeData;
  const likeSongsList = data.likeSongsList;
  const localPlaylists = local.localPlaylists;
  if (
    !["songs", "playlists", "artists", "albums", "mvs", "djs"].every((key) =>
      Array.isArray(userLikeData[key]),
    ) ||
    !isRecord(likeSongsList.detail) ||
    !Array.isArray(likeSongsList.data) ||
    !["historyList", "playList", "originalPlayList"].every((key) => Array.isArray(data[key])) ||
    !Array.isArray(localPlaylists) ||
    !Array.isArray(local.playlistSongs) ||
    !localPlaylists.every((playlist) => isRecord(playlist) && Array.isArray(playlist.songs))
  ) {
    return false;
  }
  return (
    preferences === undefined ||
    (isRecord(preferences) &&
      preferences.schemaVersion === 1 &&
      isRecord(preferences.setting) &&
      isRecord(preferences.status) &&
      isRecord(preferences.shortcut) &&
      Object.values(preferences.shortcut).every((shortcut) => typeof shortcut === "string"))
  );
};

const isCheckpointState = (value: unknown): value is AccountCheckpointState => {
  if (
    !isRecord(value) ||
    !isCursor(value.cursor) ||
    !isSnapshot(value.snapshot) ||
    !isRecord(value.versions)
  ) {
    return false;
  }
  const cursor = value.cursor;
  return Object.values(value.versions).every(
    (version) =>
      isRecord(version) &&
      isIdentity(version.operationId) &&
      isIdentity(version.deviceId) &&
      isCursor(version.deviceSeq) &&
      isCursor(version.baseCursor) &&
      version.baseCursor <= cursor &&
      typeof version.deleted === "boolean" &&
      (version.cursor === undefined || (isCursor(version.cursor) && version.cursor <= cursor)),
  );
};

/** Only encrypted snapshot/version state is suitable for local persistence. */
export const createAccountCheckpoint = async (
  accountId: number | string,
  baselineIdentity: string,
  snapshot: SPlayerVaultSnapshot,
  versions: SPlayerVersionTable,
  cursor: number,
  key: AccountCryptoKey,
): Promise<AccountCheckpointRecord> => {
  const state = { snapshot, versions, cursor };
  if (
    !isIdentity(String(accountId)) ||
    !isIdentity(baselineIdentity) ||
    !isCheckpointState(state)
  ) {
    throw new Error("Invalid account checkpoint state");
  }
  const encrypted = await encryptSPlayerOperation(
    accountId,
    {
      schemaVersion: 1,
      mutations: [
        { collection: "setting", entityId: CHECKPOINT_DOMAIN, action: "put", value: state },
      ],
    },
    checkpointMetadata(baselineIdentity, cursor),
    key,
  );
  return {
    schemaVersion: 1,
    accountId: String(accountId),
    baselineIdentity,
    cursor,
    vault: { schemaVersion: 1, nonce: encrypted.nonce, ciphertext: encrypted.ciphertext },
  };
};

/** Invalid, stale-baseline, wrong-account or corrupt records safely fall back to replay. */
export const restoreAccountCheckpoint = async (
  record: unknown,
  accountId: number | string,
  baselineIdentity: string,
  maxHeadCursor: number,
  key: AccountCryptoKey,
): Promise<AccountCheckpointState | null> => {
  try {
    if (
      !isRecord(record) ||
      record.schemaVersion !== 1 ||
      !isIdentity(baselineIdentity) ||
      record.accountId !== String(accountId) ||
      record.baselineIdentity !== baselineIdentity ||
      !isCursor(maxHeadCursor) ||
      !isCursor(record.cursor) ||
      record.cursor > maxHeadCursor ||
      !isRecord(record.vault) ||
      record.vault.schemaVersion !== 1 ||
      !isIdentity(record.vault.nonce) ||
      !isIdentity(record.vault.ciphertext)
    ) {
      return null;
    }
    const payload = await decryptSPlayerOperation(
      accountId,
      {
        ...checkpointMetadata(baselineIdentity, record.cursor),
        nonce: record.vault.nonce,
        ciphertext: record.vault.ciphertext,
      },
      key,
    );
    const mutation = payload.mutations[0];
    if (
      payload.mutations.length !== 1 ||
      !isRecord(mutation) ||
      mutation.collection !== "setting" ||
      mutation.entityId !== CHECKPOINT_DOMAIN ||
      mutation.action !== "put" ||
      !isCheckpointState(mutation.value) ||
      mutation.value.cursor !== record.cursor
    ) {
      return null;
    }
    // Do not prune the current outbox: the snapshot may already contain some of its
    // optimistic operations, but replaying all pending operations is idempotent.
    const { snapshot, versions, cursor } = mutation.value;
    return { snapshot, versions, cursor };
  } catch {
    return null;
  }
};
