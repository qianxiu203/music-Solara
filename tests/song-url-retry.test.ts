/**
 * 前端取链 502 单次补试纯 helper 测试（PROBE-PLAN 前端测试覆盖）。
 *
 * fetchSongUrlWithRetry 内嵌在浏览器脚本 js/index.js 中（非模块），测试经
 * "BEGIN SONG URL RETRY HELPERS" / "END SONG URL RETRY HELPERS" 标记注释
 * 抽取该段纯 helper 在 Node 沙箱中执行（无 harness，不引入打包步骤）。
 * 注入的 fetchImpl 与 js/index.js 的 defaultFetchSongUrlImpl 同契约：
 * 非 2xx 抛出带 status 的 Error，2xx 返回解析后的 JSON。
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const REPO_ROOT = join(__dirname, "..");
const source = readFileSync(join(REPO_ROOT, "js/index.js"), "utf8");
const BEGIN = "// BEGIN SONG URL RETRY HELPERS";
const END = "// END SONG URL RETRY HELPERS";
const start = source.indexOf(BEGIN);
const end = source.indexOf(END);
if (start < 0 || end < 0) {
  throw new Error("js/index.js 缺少 SONG URL RETRY HELPERS 标记注释，无法抽取重试 helper");
}

type SongUrlFetcher = (url: string, options?: { signal?: AbortSignal }) => Promise<Record<string, unknown>>;

function loadHelpers(): { fetchSongUrlWithRetry: (url: string, options?: Record<string, unknown>) => Promise<unknown> } {
  const helperSource = source.slice(start, end);
  const context = { fetch: async () => ({}), AbortController, setTimeout, clearTimeout, Promise };
  vm.createContext(context);
  vm.runInContext(helperSource, context);
  return context as unknown as {
    fetchSongUrlWithRetry: (url: string, options?: Record<string, unknown>) => Promise<unknown>;
  };
}

const { fetchSongUrlWithRetry } = loadHelpers();

const SONG_URL = "/proxy?types=url&id=190072&source=netease&br=320";
const SONG_DATA = { url: "http://m701.music.126.net/song.mp3" };

/** 简化：直接由用例构造带计数与契约的 fetchImpl */
function countingFetcher(
  statuses: Array<number | "reject">,
  finalBody: Record<string, unknown> = SONG_DATA
): { fetchImpl: SongUrlFetcher; calls: () => number } {
  let call = 0;
  const fetchImpl: SongUrlFetcher = async (_url, options) => {
    call += 1;
    if (options?.signal?.aborted) {
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      throw error;
    }
    const item = statuses[Math.min(call - 1, statuses.length - 1)];
    if (item === "reject") {
      throw new TypeError("Failed to fetch");
    }
    if (item !== 200) {
      const error = new Error(`Request failed with status ${item}`);
      (error as { status?: number }).status = item;
      throw error;
    }
    return finalBody;
  };
  return { fetchImpl, calls: () => call };
}

const baseOptions = {
  requestTimeoutMs: 0, // 计时行为不在此测（浏览器契约），默认关闭
  sleep: () => Promise.resolve(),
};

describe("取链 502 单次补试（PROBE-PLAN：仅明确 502 补 1 次）", () => {
  it("第一次 502、第二次成功 → 返回歌曲数据，共 2 次 HTTP 请求", async () => {
    const { fetchImpl, calls } = countingFetcher([502, 200]);
    const result = await fetchSongUrlWithRetry(SONG_URL, { ...baseOptions, fetchImpl });
    expect(result).toEqual(SONG_DATA);
    expect(calls()).toBe(2);
  });

  it("非 502（400/404/500/503）不重试 → 立即抛错且只发 1 次请求", async () => {
    for (const status of [400, 404, 500, 503]) {
      const { fetchImpl, calls } = countingFetcher([status]);
      await expect(fetchSongUrlWithRetry(SONG_URL, { ...baseOptions, fetchImpl })).rejects.toMatchObject({
        status,
      });
      expect(calls()).toBe(1);
    }
  });

  it("两次均 502 → 停止（封顶 2 次 HTTP 请求）并抛出错误", async () => {
    const { fetchImpl, calls } = countingFetcher([502, 502]);
    await expect(fetchSongUrlWithRetry(SONG_URL, { ...baseOptions, fetchImpl })).rejects.toMatchObject({
      status: 502,
    });
    expect(calls()).toBe(2);
  });

  it("补试前触发 beforeRetry（用于'正在重试播放地址…'提示），首试成功不触发", async () => {
    const { fetchImpl, calls } = countingFetcher([502, 200]);
    const beforeRetry = vi.fn();
    await fetchSongUrlWithRetry(SONG_URL, { ...baseOptions, fetchImpl, beforeRetry });
    expect(beforeRetry).toHaveBeenCalledTimes(1);
    expect(calls()).toBe(2);

    const ok = countingFetcher([200]);
    const beforeRetry2 = vi.fn();
    await fetchSongUrlWithRetry(SONG_URL, { ...baseOptions, fetchImpl: ok.fetchImpl, beforeRetry: beforeRetry2 });
    expect(beforeRetry2).not.toHaveBeenCalled();
    expect(ok.calls()).toBe(1);
  });

  it("网络挂起（fetch reject 无 status）不重试 → 只发 1 次请求", async () => {
    const { fetchImpl, calls } = countingFetcher(["reject"]);
    await expect(fetchSongUrlWithRetry(SONG_URL, { ...baseOptions, fetchImpl })).rejects.toBeInstanceOf(
      TypeError
    );
    expect(calls()).toBe(1);
  });

  it("请求被取消（signal 已 aborted）后 502 不补试", async () => {
    const { fetchImpl, calls } = countingFetcher([502, 200]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      fetchSongUrlWithRetry(SONG_URL, { ...baseOptions, fetchImpl, signal: controller.signal })
    ).rejects.toBeInstanceOf(Error);
    expect(calls()).toBe(1);
  });

  it("退避期间请求被取消（signal aborted）→ 不发第二次请求", async () => {
    const { fetchImpl, calls } = countingFetcher([502, 200]);
    const controller = new AbortController();
    const promise = fetchSongUrlWithRetry(SONG_URL, { ...baseOptions, fetchImpl, signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toMatchObject({ status: 502 });
    expect(calls()).toBe(1);
  });

  it("isCancelled() 为真（歌曲世代过期）时 502 不补试", async () => {
    const { fetchImpl, calls } = countingFetcher([502, 200]);
    await expect(
      fetchSongUrlWithRetry(SONG_URL, { ...baseOptions, fetchImpl, isCancelled: () => true })
    ).rejects.toMatchObject({ status: 502 });
    expect(calls()).toBe(1);
  });

  it("首次成功不发第二次请求", async () => {
    const { fetchImpl, calls } = countingFetcher([200]);
    const result = await fetchSongUrlWithRetry(SONG_URL, { ...baseOptions, fetchImpl });
    expect(result).toEqual(SONG_DATA);
    expect(calls()).toBe(1);
  });
});
