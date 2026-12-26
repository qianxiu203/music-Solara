import { describe, expect, it } from "vitest";
import {
  getPlatformCode,
  isConfirmedPlatform,
  mapGdToLxMusicInfo,
  mapQualityToLx,
  normalizeKuwoRid,
  UNSUPPORTED_SOURCES,
} from "../functions/lib/song-id-mapper";

describe("GD → LX 平台映射（PLAN.md 2.6 实测确认表）", () => {
  it("netease → wy（实测确认）", () => {
    expect(getPlatformCode("netease")).toBe("wy");
    expect(isConfirmedPlatform("netease")).toBe(true);
  });

  it("kuwo → kw（实测确认）", () => {
    expect(getPlatformCode("kuwo")).toBe("kw");
    expect(isConfirmedPlatform("kuwo")).toBe(true);
  });

  it("joox / bilibili 无对应平台 → null（走 GD 降级）", () => {
    expect(getPlatformCode("joox")).toBeNull();
    expect(getPlatformCode("bilibili")).toBeNull();
    expect(UNSUPPORTED_SOURCES.has("joox")).toBe(true);
    expect(UNSUPPORTED_SOURCES.has("bilibili")).toBe(true);
  });

  it("tx/kg/mg 为待实测映射，失败即降级", () => {
    expect(getPlatformCode("qq")).toBe("tx");
    expect(getPlatformCode("kugou")).toBe("kg");
    expect(getPlatformCode("migu")).toBe("mg");
    expect(isConfirmedPlatform("qq")).toBe(false);
  });

  it("未知源 → null", () => {
    expect(getPlatformCode("unknown-platform")).toBeNull();
    expect(getPlatformCode("")).toBeNull();
  });
});

describe("音质映射", () => {
  it("128→128k, 192→320k, 320→320k, 999→flac", () => {
    expect(mapQualityToLx("128")).toBe("128k");
    expect(mapQualityToLx("192")).toBe("320k");
    expect(mapQualityToLx("320")).toBe("320k");
    expect(mapQualityToLx("999")).toBe("flac");
  });

  it("非法值回退 320k", () => {
    expect(mapQualityToLx("740")).toBe("320k");
    expect(mapQualityToLx(undefined as unknown as string)).toBe("320k");
  });
});

describe("musicInfo 全字段填充（脚本探针实测：各后端读取不同字段名）", () => {
  const gdSong = {
    id: "186016",
    name: "晴天",
    artist: "周杰伦",
    album: "叶惠美",
    source: "netease",
  };

  it("netease 结果映射为 wy musicInfo，ID 原样透传", () => {
    const info = mapGdToLxMusicInfo(gdSong);
    expect(info).not.toBeNull();
    expect(info?.platform).toBe("wy");
    expect(info?.id).toBe("186016");
    // 各兼容字段携带同一 ID，后端各取所需（songId/songmid/rid/hash/musicId/copyrightId）
    expect(info?.songmid).toBe("186016");
    expect(info?.songId).toBe("186016");
    expect(info?.rid).toBe("186016");
    expect(info?.hash).toBe("186016");
    expect(info?.name).toBe("晴天");
    expect(info?.singer).toBe("周杰伦");
    expect(info?.gdSource).toBe("netease");
  });

  it("url_id 优先于 id（GD 播放 ID 可能不同于搜索 ID）", () => {
    const info = mapGdToLxMusicInfo({ ...gdSong, id: "111", url_id: "222" });
    expect(info?.id).toBe("222");
    expect(info?.gdUrlId).toBe("222");
  });

  it("artist 数组拼接为字符串", () => {
    const info = mapGdToLxMusicInfo({ ...gdSong, artist: ["周杰伦", "费玉清"] });
    expect(info?.singer).toBe("周杰伦 / 费玉清");
  });

  it("joox/bilibili/未知源返回 null（降级 GD）", () => {
    expect(mapGdToLxMusicInfo({ ...gdSong, source: "joox" })).toBeNull();
    expect(mapGdToLxMusicInfo({ ...gdSong, source: "bilibili" })).toBeNull();
    expect(mapGdToLxMusicInfo({ ...gdSong, source: "foobar" })).toBeNull();
  });

  it("空 ID 返回 null", () => {
    expect(mapGdToLxMusicInfo({ ...gdSong, id: "" })).toBeNull();
  });
});

describe("normalizeKuwoRid 酷我 rid 归一（FIX-PLAN P2）", () => {
  it.each([
    ["MUSIC_443391658", "443391658"],
    ["kw_186016", "186016"],
    ["http://www.kuwo.cn/yinyue/189860901", "189860901"],
    ["186016", "186016"],
    ["  99999  ", "99999"],
  ])("%s → %s", (input, expected) => {
    expect(normalizeKuwoRid(input)).toBe(expected);
  });

  it("无数字段保留原值（交由后端链失败降级）", () => {
    expect(normalizeKuwoRid("abc")).toBe("abc");
    expect(normalizeKuwoRid("")).toBe("");
  });

  it("提取首个 ≥4 位数字段（短数字不属于 rid）", () => {
    expect(normalizeKuwoRid("kw-88-186016")).toBe("186016");
  });
});

describe("kw 平台映射（酷我 ID 归一进 musicInfo）", () => {
  it("GD kuwo 结果带 MUSICRID_ 前缀 → 归一为纯数字 rid", () => {
    const info = mapGdToLxMusicInfo({
      id: "MUSIC_443391658",
      name: "晴天",
      artist: "周杰伦",
      source: "kuwo",
    });
    expect(info).not.toBeNull();
    expect(info?.platform).toBe("kw");
    expect(info?.id).toBe("443391658");
    expect(info?.rid).toBe("443391658");
    expect(info?.songmid).toBe("443391658");
  });

  it("url_id 带前缀时也归一（url_id 优先取值后处理）", () => {
    const info = mapGdToLxMusicInfo({
      id: "111",
      url_id: "kw_189860901",
      name: "晴天",
      artist: "周杰伦",
      source: "kuwo",
    });
    expect(info?.id).toBe("189860901");
  });

  it("纯数字 rid 原样透传", () => {
    const info = mapGdToLxMusicInfo({ id: "186016", name: "晴天", artist: "周杰伦", source: "kuwo" });
    expect(info?.id).toBe("186016");
  });

  it("netease 平台不受 rid 归一影响", () => {
    const info = mapGdToLxMusicInfo({ id: "186016", name: "晴天", artist: "周杰伦", source: "netease" });
    expect(info?.id).toBe("186016");
  });
});
