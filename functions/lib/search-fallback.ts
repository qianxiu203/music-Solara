/**
 * 搜索源替代方案（PLAN.md 2.3 方案 A：网易 API）
 *
 * GD API 当前 521 不可用时的独立搜索/歌词/封面/榜单路径（P1）。
 * 仅覆盖 source=netease；返回结构与 GD API 保持一致，前端零改动。
 * 方案 B（社区 QQ/酷我 API）按计划为 P2 备用，本阶段未实现。
 */

export interface GdSongShape {
  id: string;
  name: string;
  artist: string | string[];
  album: string;
  pic_id: string;
  url_id: string;
  lyric_id: string;
  source: string;
}

const NETEASE_API_BASE = "https://music.163.com";

const NETEASE_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Referer: "https://music.163.com/",
};

async function fetchJson(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs = 4000
): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      headers: NETEASE_HEADERS,
      signal: controller.signal,
    });
    if (response.status !== 200) {
      return null;
    }
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function mapNeteaseSongs(payload: unknown): GdSongShape[] | null {
  const data = payload as { result?: { songs?: NeteaseSong[] } } | null;
  const songs = data?.result?.songs;
  if (!Array.isArray(songs) || songs.length === 0) {
    return null;
  }
  return songs.map((song) => ({
    id: String(song.id),
    name: song.name || "",
    artist: (song.artists || []).map((artist) => artist.name).filter(Boolean).join(" / "),
    album: song.album?.name || "",
    pic_id: String(song.album?.pic_str ?? song.album?.pic ?? song.album?.picUrl ?? ""),
    url_id: String(song.id),
    lyric_id: String(song.id),
    source: "netease",
  }));
}

interface NeteaseSong {
  id: number;
  name: string;
  artists?: Array<{ name?: string }>;
  album?: { name?: string; pic_str?: string | number; pic?: string | number; picUrl?: string };
}

/** 搜索（GD /search 的 netease 源替代） */
export async function neteaseSearch(
  keyword: string,
  count: number,
  page: number,
  fetchImpl: typeof fetch
): Promise<GdSongShape[] | null> {
  const safeCount = Math.max(1, Math.min(100, Math.trunc(count) || 20));
  const safePage = Math.max(1, Math.trunc(page) || 1);
  const params = new URLSearchParams({
    s: keyword || "",
    limit: String(safeCount),
    offset: String((safePage - 1) * safeCount),
    type: "1",
  });
  const payload = await fetchJson(`${NETEASE_API_BASE}/api/search/pc?${params.toString()}`, fetchImpl);
  return mapNeteaseSongs(payload);
}

/** 歌词（GD /lyric 的替代）：返回 {lyric, tlyric}，与 GD 一致只保证 lyric 字段 */
export async function neteaseLyric(
  id: string,
  fetchImpl: typeof fetch
): Promise<{ lyric: string; tlyric: string } | null> {
  const params = new URLSearchParams({ id: String(id || ""), lv: "1", kv: "1", tv: "-1" });
  const payload = (await fetchJson(`${NETEASE_API_BASE}/api/song/lyric?${params.toString()}`, fetchImpl)) as {
    lrc?: { lyric?: string };
    tlyric?: { lyric?: string };
  } | null;
  const lyric = payload?.lrc?.lyric || "";
  if (!lyric) {
    return null;
  }
  return { lyric, tlyric: payload?.tlyric?.lyric || "" };
}

/** 封面（GD /pic 的替代）：返回 {url} */
export async function neteasePic(
  id: string,
  fetchImpl: typeof fetch
): Promise<{ url: string } | null> {
  const songId = String(id || "");
  if (!/^\d+$/.test(songId)) {
    return null;
  }
  const payload = (await fetchJson(
    `${NETEASE_API_BASE}/api/song/detail/?id=[${songId}]&ids=[${songId}]`,
    fetchImpl
  )) as { songs?: Array<{ al?: { picUrl?: string }; album?: { picUrl?: string } }> } | null;
  const picUrl = payload?.songs?.[0]?.al?.picUrl || payload?.songs?.[0]?.album?.picUrl || "";
  if (!picUrl) {
    return null;
  }
  return { url: picUrl.replace(/^http:/, "https:") };
}

/** 播放链接兜底（GD /url 的 netease 替代）：网易免费外链，302 到 CDN 直链 */
export async function neteaseSongUrl(
  id: string,
  fetchImpl: typeof fetch
): Promise<{ url: string } | null> {
  const songId = String(id || "");
  if (!/^\d+$/.test(songId)) {
    return null;
  }
  // 先用 detail 接口确认歌曲存在，避免把必然 403 的外链返回给前端
  const detail = await fetchJson(
    `${NETEASE_API_BASE}/api/song/detail/?id=[${songId}]&ids=[${songId}]`,
    fetchImpl
  );
  const songs = (detail as { songs?: Array<{ id?: number }> } | null)?.songs;
  if (!Array.isArray(songs) || songs.length === 0) {
    return null;
  }
  return { url: `${NETEASE_API_BASE}/song/media/outer/url?id=${songId}` };
}

interface NeteasePlaylistTrack {
  id?: number;
  name?: string;
  ar?: Array<{ name?: string }>;
  artists?: Array<{ name?: string }>;
  al?: { name?: string; pic_str?: string | number; pic?: string | number; picUrl?: string };
  album?: { name?: string; pic_str?: string | number; pic?: string | number; picUrl?: string };
}

/** 榜单（GD /playlist 的替代）：输出 GD 兼容的 {playlist:{tracks:[...]}} */
export async function neteasePlaylist(
  playlistId: string,
  fetchImpl: typeof fetch
): Promise<{ playlist: { tracks: Array<Record<string, unknown>> } } | null> {
  const params = new URLSearchParams({ id: String(playlistId || ""), n: "200" });
  const payload = (await fetchJson(`${NETEASE_API_BASE}/api/playlist/detail?${params.toString()}`, fetchImpl)) as {
    result?: { tracks?: NeteasePlaylistTrack[] };
    playlist?: { tracks?: NeteasePlaylistTrack[] };
  } | null;
  const tracks = payload?.result?.tracks || payload?.playlist?.tracks || [];
  if (!Array.isArray(tracks) || tracks.length === 0) {
    return null;
  }
  const mapped = tracks.map((track) => {
    const artists = track.ar || track.artists || [];
    const album = track.al || track.album || {};
    return {
      id: String(track.id),
      name: track.name || "",
      ar: artists.map((artist) => ({ name: artist.name || "" })),
      al: {
        name: album.name || "",
        pic_str: album.pic_str != null ? String(album.pic_str) : "",
        pic: album.pic != null ? String(album.pic) : "",
        picUrl: album.picUrl || "",
      },
    };
  });
  return { playlist: { tracks: mapped } };
}
