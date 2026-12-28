/**
 * GD 搜索结果 → LX musicInfo 映射（PLAN.md 2.6 / 3.1.3，FIX-PLAN 2.4 P2，ALLINONE 方案 5.2）
 *
 * 实测（探路 + v1.0.5 脚本探针 + Proxy get-trap 探测）确认的映射仅两类：
 *   netease → wy（数字 id 原样透传）
 *   kuwo    → kw（数字 rid 原样透传）
 *
 * pdone allinone v1.0.0 换源后按其 src/util.js normalizeMusicInfo/primarySongKey 复核
 * （commit d078706ccc26956d9141044c6e5195ba8e833958）：
 *   wy：songmid ← songmid/songId/songid/mid/id（首非空），wy 专属回退 firstText(id)；
 *   kw：rid ← rid/songmid/id 并 strip `${source}_` 前缀 + 去 MUSIC_ 前缀（allinone 自己也剥，
 *       与 normalizeKuwoRid 双重冗余无害），kuwo.js 用 ids.rid || ids.songmid；
 *   kg：hash ← hash 字段，回退 songmid/id（hyw.js: id = ids.hash || ids.songmid）；
 *   mg：copyrightId ← copyrightId/copyrightid，回退 songmid/id（xinghai.js mg 走 copyrightId）；
 *   tx：songmid ← songmid/songId/songid/mid/id，tx.js 回退 strMediaMid/songId。
 *   各平台 ID 字段别名读取互不干扰（firstText 按序取首个非空字符串），垫片统一填充
 *   同一 ID 值到全部别名字段即可覆盖；albumId 独立读取（albumId/albumid/album_id），
 *   垫片不再用主 ID 冒充（避免污染）。
 * kw 专修（FIX-PLAN 1.4/2.4）：GD 的 kuwo ID 可能带 MUSICRID_/kw_ 等前缀或 URL 形态，
 * 部分后端（酷我官方 kuwo.cn/api/v1/music/url）要求纯数字 rid，前缀会导致必然 404；
 * normalizeKuwoRid 提取首个 ≥4 位数字段。
 * joox / bilibili 无对应 LX 平台 → 不映射，直接走 GD 降级。
 * tx/kg/mg 的「源平台 ↔ LX 平台代号」对应仍属 TENTATIVE（GD 搜索侧 ID 是否有效未实测），
 * 但字段读取规则已按 allinone src 核实；失败自动降级 GD。
 */

export interface GdSearchResult {
  id: string;
  name: string;
  artist: string | string[];
  album?: string;
  pic_id?: string;
  url_id?: string;
  lyric_id?: string;
  source: string;
}

export interface LxMusicInfo extends Record<string, unknown> {
  /** 平台主 ID（wy/kw 数字 id、tx songmid、kg hash） */
  id: string;
  /** 兼容字段：不同后端读取的字段名不同，统一填充同一 ID 值 */
  songmid: string;
  songId: string;
  rid: string;
  musicId: string;
  hash: string;
  copyrightId: string;
  name: string;
  singer: string;
  platform: string;
  /** 保留 GD 原始信息以便降级 */
  gdSource?: string;
  gdUrlId?: string;
}

/** 实测确认的映射（仅这两类会进入 LX 链路） */
export const CONFIRMED_PLATFORM_MAP: Record<string, string> = {
  netease: "wy",
  kuwo: "kw",
};

/** 待实测映射（ID 格式未确认，失败即降级 GD，不影响主链路） */
export const TENTATIVE_PLATFORM_MAP: Record<string, string> = {
  qq: "tx",
  tx: "tx",
  kugou: "kg",
  kg: "kg",
  migu: "mg",
  mg: "mg",
};

/** 无 LX 对应平台：直接降级 GD（PLAN.md 2.6 降级处理） */
export const UNSUPPORTED_SOURCES = new Set(["joox", "bilibili"]);

const ALL_PLATFORM_MAP: Record<string, string> = { ...CONFIRMED_PLATFORM_MAP, ...TENTATIVE_PLATFORM_MAP };

export function getPlatformCode(source: string): string | null {
  const normalized = (source || "").trim().toLowerCase();
  if (UNSUPPORTED_SOURCES.has(normalized)) {
    return null;
  }
  return ALL_PLATFORM_MAP[normalized] || null;
}

export function isConfirmedPlatform(source: string): boolean {
  const normalized = (source || "").trim().toLowerCase();
  return normalized in CONFIRMED_PLATFORM_MAP;
}

function joinArtist(artist: string | string[] | undefined): string {
  if (Array.isArray(artist)) {
    return artist.join(" / ");
  }
  return artist || "";
}

/**
 * 酷我 ID 归一为纯数字 rid（FIX-PLAN P2）。
 * 输入可能是 "MUSIC_123456"（酷我检索接口 MUSICRID 形态）、"kw_123456"、
 * "http://www.kuwo.cn/yinyue/123456"（URL 形态）或已干净的 "123456"。
 * 提取首个 ≥4 位数字段；无数字段时返回原值（交由后端链自行处理/失败降级）。
 */
export function normalizeKuwoRid(rawId: string | undefined | null): string {
  const value = String(rawId || "").trim();
  const match = value.match(/\d{4,}/);
  return match ? match[0] : value;
}

/** GD 音质 br（128/192/320/999）→ LX 音质（128k/320k/flac） */
export function mapQualityToLx(br: string): string {
  switch (String(br || "").trim()) {
    case "128":
      return "128k";
    case "192":
      return "320k";
    case "320":
      return "320k";
    case "999":
      return "flac";
    default:
      return "320k";
  }
}

/**
 * GD 结果 → LX musicInfo。
 * 只有确认/待测平台返回对象；joox/bilibili/未知源返回 null（调用方直接降级 GD）。
 */
export function mapGdToLxMusicInfo(gdSong: GdSearchResult): LxMusicInfo | null {
  const platform = getPlatformCode(gdSong?.source);
  if (!platform) {
    return null;
  }

  // GD 的 url_id 优先（播放链接 ID 可能与搜索 id 不同）
  let primaryId = String(gdSong.url_id || gdSong.id || "").trim();
  if (!primaryId) {
    return null;
  }
  if (platform === "kw") {
    // FIX-PLAN P2：酷我后端普遍要求纯数字 rid，带前缀的 MUSICRID_/kw_/URL 形态先归一
    primaryId = normalizeKuwoRid(primaryId);
  }

  return {
    id: primaryId,
    songmid: primaryId,
    songId: primaryId,
    rid: primaryId,
    musicId: primaryId,
    hash: primaryId,
    copyrightId: primaryId,
    // allinone 独立读取 albumId（albumId/albumid/album_id 首非空），GD 搜索结果没有
    // 可信 albumId，留空避免用主 ID 冒充导致 KG/网易侧 album 级请求误取
    name: gdSong.name || "",
    singer: joinArtist(gdSong.artist),
    platform,
    gdSource: gdSong.source,
    gdUrlId: gdSong.url_id,
  };
}
