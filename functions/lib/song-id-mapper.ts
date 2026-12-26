/**
 * GD 搜索结果 → LX musicInfo 映射（PLAN.md 2.6 / 3.1.3）
 *
 * 实测（探路 + v1.0.5 脚本探针）确认的映射仅两类：
 *   netease → wy（数字 id 原样透传）
 *   kuwo    → kw（数字 rid 原样透传）
 * joox / bilibili 无对应 LX 平台 → 不映射，直接走 GD 降级。
 * tx/kg/mg 为待实测项：ID 透传 + 全字段填充，失败自动降级 GD。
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
  const primaryId = String(gdSong.url_id || gdSong.id || "").trim();
  if (!primaryId) {
    return null;
  }

  return {
    id: primaryId,
    songmid: primaryId,
    songId: primaryId,
    rid: primaryId,
    musicId: primaryId,
    hash: primaryId,
    copyrightId: primaryId,
    albumId: primaryId,
    name: gdSong.name || "",
    singer: joinArtist(gdSong.artist),
    platform,
    gdSource: gdSong.source,
    gdUrlId: gdSong.url_id,
  };
}
