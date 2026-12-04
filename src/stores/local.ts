import type { SongType, LocalPlaylistType } from "@/types/main";
import type { LocalScopeSnapshot } from "@/types/account";
import { isAccountSnapshotEqual } from "@/utils/accountPreferences";
import { cloneDeep } from "lodash-es";
import localforage from "localforage";
import { getStartupGuestSnapshot } from "@/utils/accountScope";

export const LOCAL_ACCOUNT_CHANGED_EVENT = "splayer:local-account-changed";

// localDB
const localDB = localforage.createInstance({
  name: "local-data",
  description: "Local data of the application",
  storeName: "local",
});

/**
 * 生成本地歌单 ID（16位数字）
 * 使用时间戳 + 随机数确保唯一性
 */
const generateLocalPlaylistId = (): number => {
  const timestamp = Date.now().toString(); // 13位
  const random = Math.floor(Math.random() * 1000)
    .toString()
    .padStart(3, "0"); // 3位
  return parseInt(timestamp + random, 10);
};

/**
 * 创建 localStore 实例
 * @returns localStore 实例
 */
const createLocalStore = () => {
  // 本地歌曲
  const localSongs = ref<SongType[]>([]);
  // 本地歌单
  const localPlaylists = ref<LocalPlaylistType[]>([]);
  // 私人歌单中的在线歌曲详情
  const playlistSongs = ref<SongType[]>([]);
  // 是否初始化完成
  const isInitialized = ref(false);

  // 读取本地歌曲
  const readLocalSong = async (): Promise<SongType[]> => {
    try {
      const result = await localDB.getItem("local-songs");
      localSongs.value = (result as SongType[]) || [];
      return localSongs.value;
    } catch (error) {
      console.error("Error reading local songs:", error);
      throw error;
    }
  };

  // 更新本地歌曲
  const updateLocalSong = async (songs: SongType[]) => {
    try {
      await localDB.setItem("local-songs", cloneDeep(songs));
      localSongs.value = songs;
    } catch (error) {
      console.error("Error updating local songs:", error);
      throw error;
    }
  };

  // 删除指定歌曲
  const deleteLocalSong = async (index: number) => {
    try {
      const playlist = cloneDeep(localSongs.value);
      playlist.splice(index, 1);
      await localDB.setItem("local-songs", playlist);
      localSongs.value = playlist;
    } catch (error) {
      console.error("Error deleting local song:", error);
      throw error;
    }
  };

  /**
   * 获取封面图片并转为 base64
   * @param coverUrl 封面 URL
   * @returns base64 格式的封面数据，失败返回 undefined
   */
  const fetchCoverAsBase64 = async (coverUrl: string): Promise<string | undefined> => {
    if (!coverUrl || coverUrl.startsWith("data:")) {
      // 已经是 base64 或为空
      return coverUrl || undefined;
    }
    try {
      const response = await fetch(coverUrl);
      if (!response.ok) return undefined;
      const blob = await response.blob();
      return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result as string);
        reader.onerror = () => resolve(undefined);
        reader.readAsDataURL(blob);
      });
    } catch (error) {
      console.error("Error fetching cover:", error);
      return undefined;
    }
  };

  /**
   * 更新本地歌单封面
   * @param playlist 歌单对象
   * @param forceUpdate 是否强制更新（即使已有封面）
   */
  const updatePlaylistCover = async (
    playlist: LocalPlaylistType,
    forceUpdate: boolean = false,
  ): Promise<void> => {
    if (!forceUpdate && playlist.cover) return;

    if (playlist.songs.length === 0) {
      playlist.cover = undefined;
      return;
    }

    const firstSongId = playlist.songs[0];
    const firstSong = [...localSongs.value, ...playlistSongs.value].find(
      (song) => String(song.id) === firstSongId,
    );
    if (firstSong?.cover) {
      const base64Cover = await fetchCoverAsBase64(firstSong.cover);
      if (base64Cover) {
        playlist.cover = base64Cover;
      }
    }
  };

  // 读取本地歌单列表
  const readLocalPlaylists = async (): Promise<LocalPlaylistType[]> => {
    try {
      const [result, storedPlaylistSongs] = await Promise.all([
        localDB.getItem("local-playlists"),
        localDB.getItem("private-playlist-songs"),
      ]);
      localPlaylists.value = (result as LocalPlaylistType[]) || [];
      playlistSongs.value = (storedPlaylistSongs as SongType[]) || [];
      const guestSnapshot = await getStartupGuestSnapshot();
      if (guestSnapshot) {
        const guestPlaylists = cloneDeep(guestSnapshot.local.localPlaylists);
        const guestPlaylistSongs = cloneDeep(guestSnapshot.local.playlistSongs || []);
        localPlaylists.value = guestPlaylists;
        playlistSongs.value = guestPlaylistSongs;
        await Promise.all([
          localDB.setItem("local-playlists", guestPlaylists),
          localDB.setItem("private-playlist-songs", guestPlaylistSongs),
        ]);
      }
      isInitialized.value = true;
      return localPlaylists.value;
    } catch (error) {
      console.error("Error reading local playlists:", error);
      throw error;
    }
  };

  // 保存本地歌单列表到存储
  const saveLocalPlaylists = async () => {
    try {
      await localDB.setItem("local-playlists", cloneDeep(localPlaylists.value));
      window.dispatchEvent(new Event(LOCAL_ACCOUNT_CHANGED_EVENT));
    } catch (error) {
      console.error("Error saving local playlists:", error);
      throw error;
    }
  };

  /** 导出账户作用域数据 */
  const exportAccountSnapshot = (): LocalScopeSnapshot => ({
    localPlaylists: cloneDeep(toRaw(localPlaylists.value)),
    playlistSongs: cloneDeep(toRaw(playlistSongs.value)),
  });

  /** 应用并持久化账户作用域数据 */
  const applyAccountSnapshot = async (snapshot: LocalScopeSnapshot): Promise<void> => {
    const nextPlaylists = snapshot.localPlaylists;
    const nextPlaylistSongs = snapshot.playlistSongs || [];
    const playlistsChanged = !isAccountSnapshotEqual(toRaw(localPlaylists.value), nextPlaylists);
    const playlistSongsChanged = !isAccountSnapshotEqual(
      toRaw(playlistSongs.value),
      nextPlaylistSongs,
    );
    const writes: Promise<unknown>[] = [];

    if (playlistsChanged) {
      localPlaylists.value = cloneDeep(nextPlaylists);
      writes.push(saveLocalPlaylists());
    }
    if (playlistSongsChanged) {
      playlistSongs.value = cloneDeep(nextPlaylistSongs);
      writes.push(localDB.setItem("private-playlist-songs", cloneDeep(playlistSongs.value)));
    }
    await Promise.all(writes);
  };

  // 创建本地歌单
  const createLocalPlaylist = async (
    name: string,
    description?: string,
  ): Promise<LocalPlaylistType> => {
    const now = Date.now();
    const newPlaylist: LocalPlaylistType = {
      id: generateLocalPlaylistId(),
      name,
      description,
      songs: [],
      createTime: now,
      updateTime: now,
    };
    localPlaylists.value.push(newPlaylist);
    await saveLocalPlaylists();
    return newPlaylist;
  };

  // 更新本地歌单信息
  const updateLocalPlaylist = async (
    id: number,
    data: Partial<Pick<LocalPlaylistType, "name" | "description">>,
  ): Promise<boolean> => {
    const index = localPlaylists.value.findIndex((p) => p.id === id);
    if (index === -1) return false;
    const playlist = localPlaylists.value[index];
    if (data.name !== undefined) playlist.name = data.name;
    if (data.description !== undefined) playlist.description = data.description;
    playlist.updateTime = Date.now();
    await saveLocalPlaylists();
    return true;
  };

  // 删除本地歌单
  const deleteLocalPlaylist = async (id: number): Promise<boolean> => {
    const index = localPlaylists.value.findIndex((p) => p.id === id);
    if (index === -1) return false;
    localPlaylists.value.splice(index, 1);
    await saveLocalPlaylists();
    return true;
  };

  // 添加歌曲到本地歌单
  const addSongsToLocalPlaylist = async (
    playlistId: number,
    songIds: string[],
  ): Promise<{ success: boolean; addedCount: number }> => {
    const playlist = localPlaylists.value.find((p) => p.id === playlistId);
    if (!playlist) return { success: false, addedCount: 0 };

    // 过滤已存在的歌曲
    const existingIds = new Set(playlist.songs);
    const newIds = songIds.filter((id) => !existingIds.has(id));
    if (newIds.length === 0) return { success: true, addedCount: 0 };
    const oldFirstSongId = playlist.songs[0];
    // 后添加的歌曲放在前面
    playlist.songs.unshift(...newIds);
    playlist.updateTime = Date.now();
    // 如果第一首歌曲变了（或者之前没有歌曲），则更新封面
    const newFirstSongId = playlist.songs[0];
    if (oldFirstSongId !== newFirstSongId) {
      await updatePlaylistCover(playlist, true);
    }
    await saveLocalPlaylists();
    return { success: true, addedCount: newIds.length };
  };

  /** 添加歌曲详情到私人歌单 */
  const addSongsToPrivatePlaylist = async (
    playlistId: number,
    songs: SongType[],
  ): Promise<{ success: boolean; addedCount: number }> => {
    const result = await addSongsToLocalPlaylist(
      playlistId,
      songs.map((song) => String(song.id)),
    );
    if (!result.success) return result;

    const songMap = new Map(playlistSongs.value.map((song) => [String(song.id), song]));
    for (const song of songs) songMap.set(String(song.id), cloneDeep(toRaw(song)));
    playlistSongs.value = [...songMap.values()];
    const playlist = localPlaylists.value.find((item) => item.id === playlistId);
    if (playlist && result.addedCount > 0) await updatePlaylistCover(playlist, true);
    await Promise.all([
      localDB.setItem("private-playlist-songs", cloneDeep(playlistSongs.value)),
      saveLocalPlaylists(),
    ]);
    return result;
  };

  // 从本地歌单移除歌曲
  const removeSongsFromLocalPlaylist = async (
    playlistId: number,
    songIds: string[],
  ): Promise<boolean> => {
    const playlist = localPlaylists.value.find((p) => p.id === playlistId);
    if (!playlist) return false;

    const idsToRemove = new Set(songIds);
    const oldFirstSongId = playlist.songs[0];
    playlist.songs = playlist.songs.filter((id) => !idsToRemove.has(id));
    playlist.updateTime = Date.now();

    // 如果第一首歌曲变了，更新封面
    const newFirstSongId = playlist.songs[0];
    if (oldFirstSongId !== newFirstSongId) {
      await updatePlaylistCover(playlist, true);
    }

    await saveLocalPlaylists();
    return true;
  };

  // 获取本地歌单详情（包含歌曲列表）
  const getLocalPlaylistDetail = (
    id: number,
  ): { playlist: LocalPlaylistType; songs: SongType[] } | null => {
    const playlist = localPlaylists.value.find((p) => p.id === id);
    if (!playlist) return null;

    // 根据歌单中的歌曲ID获取完整歌曲信息
    const songsMap = new Map(
      [...localSongs.value, ...playlistSongs.value].map((song) => [String(song.id), song]),
    );
    const songs = playlist.songs
      .map((songId) => songsMap.get(songId))
      .filter((s): s is SongType => s !== undefined);

    return { playlist, songs };
  };

  /**
   * 重排本地歌单中的歌曲顺序
   * @param playlistId 歌单 ID
   * @param fromIndex 源位置索引
   * @param toIndex 目标位置索引
   */
  const reorderSongsInLocalPlaylist = async (
    playlistId: number,
    fromIndex: number,
    toIndex: number,
  ): Promise<boolean> => {
    const playlist = localPlaylists.value.find((p) => p.id === playlistId);
    if (!playlist) return false;
    if (fromIndex < 0 || fromIndex >= playlist.songs.length) return false;
    if (toIndex < 0 || toIndex >= playlist.songs.length) return false;
    if (fromIndex === toIndex) return true;

    const [movedId] = playlist.songs.splice(fromIndex, 1);
    playlist.songs.splice(toIndex, 0, movedId);
    playlist.updateTime = Date.now();

    await saveLocalPlaylists();
    return true;
  };

  /**
   * 判断是否为本地歌单 ID
   * @param id 歌单 ID
   */
  const isLocalPlaylist = (id: number | string | undefined | null): boolean => {
    if (!id) return false;
    const strId = id.toString();
    // 检查是否存在于本地歌单列表
    return localPlaylists.value.some((p) => p.id.toString() === strId);
  };

  // 直接初始化数据
  readLocalSong();
  readLocalPlaylists();

  return reactive({
    localSongs,
    localPlaylists,
    playlistSongs,
    isInitialized,
    readLocalSong,
    updateLocalSong,
    deleteLocalSong,
    readLocalPlaylists,
    exportAccountSnapshot,
    applyAccountSnapshot,
    createLocalPlaylist,
    updateLocalPlaylist,
    deleteLocalPlaylist,
    addSongsToLocalPlaylist,
    addSongsToPrivatePlaylist,
    removeSongsFromLocalPlaylist,
    reorderSongsInLocalPlaylist,
    getLocalPlaylistDetail,
    isLocalPlaylist,
  });
};

// 创建全局的 localStore 实例
const localStoreInstance = createLocalStore();

/**
 * 获取本地歌单存储实例
 * @returns 本地歌单存储实例
 */
export const useLocalStore = () => {
  return localStoreInstance;
};
