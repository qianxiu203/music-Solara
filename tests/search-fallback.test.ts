import { describe, expect, it } from "vitest";
import {
  neteaseSearch,
  neteaseLyric,
  neteasePic,
  neteaseSongUrl,
  neteasePlaylist,
} from "../functions/lib/search-fallback";

function makeFetchWith(payload: unknown, status = 200): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(payload), {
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
