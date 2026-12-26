/**
 * 搜索源替代方案（PLAN.md 2.3 方案 A：网易 API + FIX-PLAN 2.5 P3 社区 API 降级链）
 *
 * 实测基线（2026-12-26，本机直连）：
 * - GD API：连接超时（10s 无响应）→ 搜索必然 502 upstream_unavailable
 *   （FIX-PLAN 中"429 rate_limited"与实测不符：网易网关返回的是 HTTP 200 + body
 *   code:-462 验证墙，映射层拿不到歌曲，最终对外表现为同一 502）
 * - 网易 api/search/pc：HTTP 200 但 code:-462（风控验证墙）→ 本方案 A 实际不可用，
 *   保留代码作为降级链末位，恢复时自动生效
 * - FIX-PLAN 点名的两个社区端点均已下线：u.qiuquan.cc DNS 不存在、
 *   kuwo-api.vercel.app 返回 DEPLOYMENT_NOT_FOUND
 * - 实测存活并采用的替代端点：
 *   1. api.i-meto.com meting（netease 聚合，返回含真实网易歌曲 id 的数组）
 *   2. search.kuwo.cn/r.s（酷我官方检索，非标准 JSON——单引号/无引号键，需清洗）
 * 降级链：i-meto → 酷我 r.s → 网易 pc（风控墙恢复时生效）。任一命中即返回。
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

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const NETEASE_HEADERS: Record<string, string> = {
  "User-Agent": BROWSER_UA,
  Referer: "https://music.163.com/",
};

const KUWO_HEADERS: Record<string, string> = {
  "User-Agent": BROWSER_UA,
};

const IMETO_ENDPOINT = "https://api.i-meto.com/meting/api";
const KUWO_RS_ENDPOINT = "https://search.kuwo.cn/r.s";

function toSafeString(value: unknown): string {
  return value == null ? "" : String(value);
}

function stripHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchJson(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs = 4000,
  headers: Record<string, string> = NETEASE_HEADERS
): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      headers,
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

interface MetingEntry {
  title?: unknown;
  author?: unknown;
  url?: unknown;
  pic?: unknown;
  lrc?: unknown;
}

/** meting 返回的是带 auth 的代理回调 URL，真实歌曲 id 藏在其 query 里 */
function extractMetingId(rawUrl: unknown, type: "url" | "pic" | "lrc"): string {
  const value = toSafeString(rawUrl);
  if (!value) {
    return "";
  }
  try {
    const id = new URL(value).searchParams.get("id");
    if (id && /^\d+$/.test(id)) {
      return id;
    }
  } catch {
    // 非标准 URL，忽略
  }
  const match = value.match(new RegExp(`[?&]type=${type}&id=(\\d+)`));
  return match ? match[1] : "";
}

/** meting 标题常带"(原唱 xxx)"等后缀，截掉括号尾巴作为歌名 */
function metingTitleToName(title: string): string {
  const cleaned = stripHtmlEntities(title);
  const match = cleaned.match(/^(.*?)\s*[(（][^()（）]*[)）]/);
  const name = (match ? match[1] : cleaned).trim();
  return name || cleaned;
}

/**
 * 社区降级 1：i-meto meting 聚合搜索（实测存活，返回真实网易歌曲 id）。
 * meting 无分页/limit 参数，一次返回约 30 条，这里本地切片模拟 count/page。
 */
export async function neteaseSearchViaMeting(
  keyword: string,
  count: number,
  page: number,
  fetchImpl: typeof fetch,
  timeoutMs = 3500
): Promise<GdSongShape[] | null> {
  const kw = (keyword || "").trim();
  if (!kw) {
    return null;
  }
  const safeCount = Math.max(1, Math.min(100, Math.trunc(count) || 20));
  const safePage = Math.max(1, Math.trunc(page) || 1);
  const payload = await fetchJson(
    `${IMETO_ENDPOINT}?server=netease&type=search&id=${encodeURIComponent(kw)}`,
    fetchImpl,
    timeoutMs,
    KUWO_HEADERS
  );
  if (!Array.isArray(payload)) {
    return null;
  }
  const mapped: GdSongShape[] = [];
  for (const entry of payload as MetingEntry[]) {
    const songId = extractMetingId(entry.url, "url");
    if (!songId) {
      continue;
    }
    mapped.push({
      id: songId,
      name: metingTitleToName(toSafeString(entry.title)),
      artist: stripHtmlEntities(toSafeString(entry.author)),
      album: "",
      // pic_id/lyric_id 填歌曲 id：neteasePic/neteaseLyric 均按歌曲 id 解析详情
      pic_id: extractMetingId(entry.pic, "pic") || songId,
      url_id: songId,
      lyric_id: extractMetingId(entry.lrc, "lrc") || songId,
      source: "netease",
    });
  }
  if (mapped.length === 0) {
    return null;
  }
  const start = (safePage - 1) * safeCount;
  const windowed = mapped.slice(start, start + safeCount);
  return windowed.length > 0 ? windowed : mapped.slice(0, safeCount);
}

/**
 * 酷我 r.s 返回的是"单引号 + 无引号键"的 JS 对象字面量（非标准 JSON），
 * 值内可含冒号/逗号（如 MINFO），必须按字符串边界状态机清洗，不能用裸正则。
 */
export function sanitizeKuwoRsJson(text: string): string {
  let out = "";
  let inString = false;
  let i = 0;
  const n = text.length;
  const keyAt = /^([A-Za-z0-9_]+)(\s*:)/;
  while (i < n) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") {
        out += ch;
        if (i + 1 < n) {
          out += text[i + 1];
        }
        i += 2;
        continue;
      }
      if (ch === "'") {
        inString = false;
        out += '"';
      } else {
        out += ch;
      }
      i += 1;
      continue;
    }
    if (ch === "'") {
      inString = true;
      out += '"';
      i += 1;
      continue;
    }
    const match = keyAt.exec(text.slice(i, i + 128));
    if (match) {
      out += `"${match[1]}"${match[2]}`;
      i += match[0].length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

interface KuwoRsItem {
  MUSICRID?: unknown;
  SONGNAME?: unknown;
  ARTIST?: unknown;
  ALBUM?: unknown;
  ALBUMID?: unknown;
  [key: string]: unknown;
}

function mapKuwoRsSongs(payload: unknown, page: number, count: number): GdSongShape[] | null {
  const data = payload as { abslist?: KuwoRsItem[]; ABSLIST?: KuwoRsItem[] } | null;
  const items = data?.abslist || data?.ABSLIST;
  if (!Array.isArray(items) || items.length === 0) {
    return null;
  }
  const mapped: GdSongShape[] = [];
  for (const item of items) {
    const rawRid = toSafeString(item.MUSICRID ?? item.musicrid);
    // MUSICRID 形如 MUSIC_123456；song-id-mapper.normalizeKuwoRid 语义一致，这里内联提取
    const ridMatch = rawRid.match(/(\d{4,})/);
    const rid = ridMatch ? ridMatch[1] : rawRid;
    if (!/^\d+$/.test(rid)) {
      continue;
    }
    const name = stripHtmlEntities(toSafeString(item.SONGNAME ?? item.songname));
    if (!name) {
      continue;
    }
    mapped.push({
      id: rid,
      name,
      artist: stripHtmlEntities(toSafeString(item.ARTIST ?? item.artist)),
      album: stripHtmlEntities(toSafeString(item.ALBUM ?? item.album)),
      pic_id: stripHtmlEntities(toSafeString(item.ALBUMID ?? item.albumid)),
      url_id: rid,
      lyric_id: rid,
      source: "kuwo",
    });
  }
  if (mapped.length === 0) {
    return null;
  }
  const start = (Math.max(1, page) - 1) * count;
  const windowed = mapped.slice(start, start + count);
  return windowed.length > 0 ? windowed : mapped;
}

/**
 * 社区降级 2：酷我官方检索接口 r.s（实测存活；非标准 JSON 需清洗后解析）。
 * FIX-PLAN 2.5 点名的 qqMusicSearch（u.qiuquan.cc）实测 DNS 已下线，酷我作为替代。
 */
export async function kuwoRsSearch(
  keyword: string,
  count: number,
  page: number,
  fetchImpl: typeof fetch,
  timeoutMs = 3500
): Promise<GdSongShape[] | null> {
  const kw = (keyword || "").trim();
  if (!kw) {
    return null;
  }
  const safeCount = Math.max(1, Math.min(50, Math.trunc(count) || 20));
  const safePage = Math.max(1, Math.trunc(page) || 1);
  const params = new URLSearchParams({
    all: kw,
    ft: "music",
    itemset: "web_2016",
    pn: String(safePage - 1),
    rn: String(safeCount),
    rformat: "json",
    encoding: "utf8",
    vipver: "MUSIC_8.0.3.0_BCS2",
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let text: string | null = null;
  try {
    const response = await fetchImpl(`${KUWO_RS_ENDPOINT}?${params.toString()}`, {
      headers: KUWO_HEADERS,
      signal: controller.signal,
    });
    if (response.status === 200) {
      text = await response.text();
    }
  } catch {
    text = null;
  } finally {
    clearTimeout(timer);
  }
  if (!text) {
    return null;
  }
  let payload: unknown = null;
  try {
    payload = JSON.parse(text);
  } catch {
    try {
      payload = JSON.parse(sanitizeKuwoRsJson(text));
    } catch {
      return null;
    }
  }
  return mapKuwoRsSongs(payload, safePage, safeCount);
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
