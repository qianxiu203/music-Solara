import { describe, expect, it } from "vitest";
import {
  neteaseSearch,
  neteaseLyric,
  neteasePic,
  neteaseSongUrl,
  neteasePlaylist,
} from "../functions/lib/search-fallback";

function makeFetchWith(payload: unknown, status = 200): typeof fetch {
  // 字符串 payload 原样返回（用于酷我 r.s 伪 JSON 等非标准响应体）
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return (async () =>
    new Response(body, {
      status,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
}

describe("网易搜索替代（GD 521 时的独立路径）", () => {
  it("搜索结果映射为 GD 兼容结构", async () => {
    const fetchImpl = makeFetchWith({
      result: {
        songs: [
          {
            id: 186016,
            name: "晴天",
            artists: [{ name: "周杰伦" }],
            album: { name: "叶惠美", pic_str: "109951163279174292" },
          },
        ],
      },
    });
    const results = await neteaseSearch("晴天", 20, 1, fetchImpl);
    expect(results).toHaveLength(1);
    expect(results?.[0]).toEqual({
      id: "186016",
      name: "晴天",
      artist: "周杰伦",
      album: "叶惠美",
      pic_id: "109951163279174292",
      url_id: "186016",
      lyric_id: "186016",
      source: "netease",
    });
  });

  it("空结果/非 200 → null（上层返回 502）", async () => {
    expect(await neteaseSearch("x", 20, 1, makeFetchWith({ result: { songs: [] } }))).toBeNull();
    expect(await neteaseSearch("x", 20, 1, makeFetchWith({}, 500))).toBeNull();
  });

  it("歌词返回 {lyric} 结构", async () => {
    const fetchImpl = makeFetchWith({ lrc: { lyric: "[00:00.0]晴天" }, tlyric: { lyric: "" } });
    const data = await neteaseLyric("186016", fetchImpl);
    expect(data?.lyric).toContain("晴天");
  });

  it("封面返回 https URL", async () => {
    const fetchImpl = makeFetchWith({ songs: [{ al: { picUrl: "http://p1.music.126.net/x.jpg" } }] });
    const data = await neteasePic("186016", fetchImpl);
    expect(data?.url).toBe("https://p1.music.126.net/x.jpg");
  });

  it("非数字 ID 直接拒绝（不发起请求）", async () => {
    let called = false;
    const spyFetch = (async () => {
      called = true;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    expect(await neteasePic("abc", spyFetch)).toBeNull();
    expect(await neteaseSongUrl("abc", spyFetch)).toBeNull();
    expect(called).toBe(false);
  });

  it("播放链接兜底返回网易外链", async () => {
    const fetchImpl = makeFetchWith({ songs: [{ id: 186016 }] });
    const data = await neteaseSongUrl("186016", fetchImpl);
    expect(data?.url).toBe("https://music.163.com/song/media/outer/url?id=186016");
  });

  it("榜单映射保留 playlist.tracks 结构（前端 getRadarPlaylist 兼容）", async () => {
    const fetchImpl = makeFetchWith({
      result: {
        tracks: [{ id: 1, name: "A", ar: [{ name: "X" }], al: { name: "AL", pic: 111 } }],
      },
    });
    const data = await neteasePlaylist("3778678", fetchImpl);
    const track = data?.playlist.tracks[0] as Record<string, unknown>;
    expect(track.id).toBe("1");
    expect((track.ar as Array<{ name: string }>)[0].name).toBe("X");
    expect((track.al as Record<string, unknown>).pic).toBe("111");
  });
});

// ============ 社区 API 降级链（FIX-PLAN P3，端点存活实测 2026-12-26） ============

import {
  neteaseSearchViaMeting,
  kuwoRsSearch,
  sanitizeKuwoRsJson,
} from "../functions/lib/search-fallback";

function metingEntry(id: number, title: string, author: string) {
  return {
    title,
    author,
    url: `https://api.i-meto.com/meting/api?server=netease&type=url&id=${id}&auth=a${id}`,
    pic: `https://api.i-meto.com/meting/api?server=netease&type=pic&id=${id * 1000}&auth=b${id}`,
    lrc: `https://api.i-meto.com/meting/api?server=netease&type=lrc&id=${id}&auth=c${id}`,
  };
}

describe("i-meto meting 社区搜索（降级链 1）", () => {
  it("映射 meting 数组为 GD 兼容结构，歌名截掉括号尾巴、id 从代理 URL 提取", async () => {
    const fetchImpl = makeFetchWith([
      metingEntry(2668397359, "晴天 (原唱 周杰伦)", "RyaVocal"),
      metingEntry(186016, "晴天&nbsp;(Live)", "周杰伦"),
    ]);
    const results = await neteaseSearchViaMeting("晴天", 20, 1, fetchImpl);
    expect(results).toHaveLength(2);
    expect(results?.[0]).toEqual({
      id: "2668397359",
      name: "晴天",
      artist: "RyaVocal",
      album: "",
      pic_id: "2668397359000",
      url_id: "2668397359",
      lyric_id: "2668397359",
      source: "netease",
    });
    expect(results?.[1].name).toBe("晴天");
    expect(results?.[1].id).toBe("186016");
  });

  it("count/page 本地切片（meting 无分页参数）", async () => {
    const items = Array.from({ length: 30 }, (_, i) => metingEntry(1000 + i, `歌${i}`, "作者"));
    const results = await neteaseSearchViaMeting("x", 5, 2, makeFetchWith(items));
    expect(results).toHaveLength(5);
    expect(results?.[0].id).toBe("1005");
    expect(results?.[4].id).toBe("1009");
  });

  it("越界页返回末尾可用条目", async () => {
    const items = Array.from({ length: 3 }, (_, i) => metingEntry(2000 + i, `歌${i}`, "作者"));
    const results = await neteaseSearchViaMeting("x", 20, 5, makeFetchWith(items));
    expect(results?.length).toBe(3);
  });

  it("无 url id 的条目被跳过", async () => {
    const fetchImpl = makeFetchWith([
      { title: "坏数据", author: "x" },
      metingEntry(186016, "晴天", "周杰伦"),
    ]);
    const results = await neteaseSearchViaMeting("晴天", 20, 1, fetchImpl);
    expect(results).toHaveLength(1);
    expect(results?.[0].id).toBe("186016");
  });

  it.each([
    ["非数组", { error: "unknown type" }],
    ["空数组", []],
    ["全是坏条目", [{ title: "a", author: "b" }]],
  ])("%s → null", async (_label, payload) => {
    expect(await neteaseSearchViaMeting("x", 20, 1, makeFetchWith(payload))).toBeNull();
  });
});

describe("酷我 r.s 检索（降级链 2，非标准 JSON）", () => {
  // 实测响应样本片段：单引号 + 无引号键 + MINFO 值内含冒号/逗号
  const kuwoSample = `{'ARTISTPIC':'','HIT':'3575','HITMODE':'song','PN':'1','RN':'2','SHOW':'2','TOTAL':'3575','abslist':[{'AARTIST':'','ALBUM':'晴天&nbsp;(深情版)','ALBUMID':'61927992','ARTIST':'Lucky小爱','MINFO':'level:ff,bitrate:2000,format:flac,size:29.93Mb;level:p,bitrate:192,format:ogg','MUSICRID':'MUSIC_443391658','SONGNAME':'晴天&nbsp;(深情版)','DURATION':'278'},{'AARTIST':'','ALBUM':'叶惠美','ALBUMID':'108255','ARTIST':'周杰伦','MINFO':'level:ff,bitrate:2000,format:flac','MUSICRID':'MUSIC_189860901','SONGNAME':'晴天','DURATION':'269'}]}`;

  it("sanitizeKuwoRsJson 单引号转双引号、无引号键加引号，值内容保持原样", () => {
    const sanitized = sanitizeKuwoRsJson(kuwoSample);
    const parsed = JSON.parse(sanitized) as { abslist: Array<{ MINFO: string }> };
    expect(parsed.abslist[0].MINFO).toBe("level:ff,bitrate:2000,format:flac,size:29.93Mb;level:p,bitrate:192,format:ogg");
    expect(parsed.abslist).toHaveLength(2);
  });

  it("r.s 伪 JSON 解析并映射为 GD 兼容结构（rid 去前缀，source=kuwo）", async () => {
    const fetchImpl = makeFetchWith(kuwoSample);
    const results = await kuwoRsSearch("晴天", 20, 1, fetchImpl);
    expect(results).toHaveLength(2);
    expect(results?.[0]).toEqual({
      id: "443391658",
      name: "晴天 (深情版)",
      artist: "Lucky小爱",
      album: "晴天 (深情版)",
      pic_id: "61927992",
      url_id: "443391658",
      lyric_id: "443391658",
      source: "kuwo",
    });
    expect(results?.[1].id).toBe("189860901");
    expect(results?.[1].artist).toBe("周杰伦");
  });

  it("无 MUSICRID 或无歌名的条目被跳过", async () => {
    const sample = `{'abslist':[{'ARTIST':'x','SONGNAME':'无rid'},{'MUSICRID':'MUSIC_1234','SONGNAME':'ok'}]}`;
    const results = await kuwoRsSearch("x", 20, 1, makeFetchWith(sample));
    expect(results).toHaveLength(1);
    expect(results?.[0].id).toBe("1234");
  });

  it("非 200 / 不可解析响应 → null", async () => {
    const bad = makeFetchWith("not json at all", 200);
    expect(await kuwoRsSearch("x", 20, 1, bad)).toBeNull();
    const err = makeFetchWith({}, 500);
    expect(await kuwoRsSearch("x", 20, 1, err)).toBeNull();
  });
});
