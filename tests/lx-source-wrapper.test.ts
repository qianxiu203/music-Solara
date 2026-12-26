import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  fetchLxUrl,
  isLxEnabled,
  loadLxSource,
  LX_SOURCES,
  verifyUrlLive,
  defaultLivenessConfig,
} from "../functions/lib/lx-source-wrapper";
import { LX_SOURCE_FILES } from "../functions/lib/lx-source-embed";

const REPO_ROOT = join(__dirname, "..");

/** 真实源脚本 + 可控 fetch：用于端到端加载测试 */
function makeFetch(
  responder: (url: string, init?: RequestInit) => Response | Promise<Response>
): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(responder(String(input), init))) as typeof fetch;
}

const realSourceFile = LX_SOURCES.jiaru1_yinyueyuan.file;

describe("源脚本入库与嵌入一致性", () => {
  it("嵌入常量与仓库文件逐字节一致（禁止运行时动态拉取）", () => {
    const onDisk = readFileSync(join(REPO_ROOT, "functions/lib", realSourceFile), "utf8");
    expect(LX_SOURCE_FILES[realSourceFile]).toBe(onDisk);
  });

  it("嵌入常量包含全部源脚本文件", () => {
    for (const entry of Object.values(LX_SOURCES)) {
      expect(LX_SOURCE_FILES[entry.file]).toBeTruthy();
    }
  });
});

describe("loadLxSource（阶段门 1：LX 源加载成功，收到 inited 信号）", () => {
  it("真实源脚本加载：注册 handler 且 inited.status=true", async () => {
    const result = await loadLxSource(
      "jiaru1_yinyueyuan",
      {},
      makeFetch(() => new Response("", { status: 599 })),
      () => {}
    );
    expect(result).not.toBeNull();
    expect(result?.version).toBe("v1.0.5-20261214");
    expect(typeof result?.shim.requestHandler).toBe("function");
    expect(result?.shim.initedPayload?.status).toBe(true);
    // 实测 inited 平台清单
    expect(result?.initedPlatforms).toEqual(expect.arrayContaining(["wy", "kw", "kg", "tx", "mg", "qs"]));
  });

  it("未知源返回 null", async () => {
    const result = await loadLxSource("nonexistent", {}, makeFetch(() => new Response("")), () => {});
    expect(result).toBeNull();
  });

  it("源脚本执行异常被捕获，不向上抛（Worker 不崩）", async () => {
    // 篡改嵌入内容模拟损坏脚本
    const mod = await import("../functions/lib/lx-source-embed");
    const original = mod.LX_SOURCE_FILES[realSourceFile];
    (mod as { LX_SOURCE_FILES: Record<string, string> }).LX_SOURCE_FILES[realSourceFile] =
      "throw new Error('corrupted script')";
    try {
      const result = await loadLxSource("jiaru1_yinyueyuan", {}, makeFetch(() => new Response("")), () => {});
      expect(result).toBeNull();
    } finally {
      (mod as { LX_SOURCE_FILES: Record<string, string> }).LX_SOURCE_FILES[realSourceFile] = original;
    }
  });
});

describe("沙箱隔离（源脚本仅具备 lx.request 网络能力）", () => {
  it("脚本内部无法访问 Worker env/全局（globalThis 只含 lx）", async () => {
    const mod = await import("../functions/lib/lx-source-embed");
    const original = mod.LX_SOURCE_FILES[realSourceFile];
    // 与真实脚本一致，经 globalThis.lx 访问（沙箱 globalThis 只含 lx）；
    // loadLxSource 要求注册 handler，探测脚本同步注册 no-op handler
    (mod as { LX_SOURCE_FILES: Record<string, string> }).LX_SOURCE_FILES[realSourceFile] =
      "globalThis.lx.on('request', () => {}); globalThis.lx.send('inited', { status: typeof globalThis.fetch === 'undefined' && typeof globalThis.caches === 'undefined' })";
    try {
      const result = await loadLxSource("jiaru1_yinyueyuan", {}, makeFetch(() => new Response("")), () => {});
      // status=true 表示 fetch/caches 在沙箱中不可见
      expect(result?.shim.initedPayload?.status).toBe(true);
    } finally {
      (mod as { LX_SOURCE_FILES: Record<string, string> }).LX_SOURCE_FILES[realSourceFile] = original;
    }
  });
});

describe("isLxEnabled 环境变量开关（快速禁用）", () => {
  it.each([
    [{ LX_ENABLE: "false" }, false],
    [{ LX_ENABLE: "0" }, false],
    [{ LX_ENABLE: "off" }, false],
    [{ LX_ENABLE: "no" }, false],
    [{ LX_SOURCE: "disabled" }, false],
    [{ LX_ENABLE: "true" }, true],
    [{}, true],
    [undefined, true],
  ])("env=%j → %j", (env, expected) => {
    expect(isLxEnabled(env)).toBe(expected);
  });
});

describe("verifyUrlLive 三级验活", () => {
  const ok = () => Promise.resolve(new Response(null, { status: 200 }));
  const fail = () => Promise.resolve(new Response(null, { status: 502 }));

  it("HEAD 2xx/3xx 通过（Level 1）", async () => {
    const config = defaultLivenessConfig(makeFetch(ok));
    expect(await verifyUrlLive("https://cdn.test/song.flac", makeFetch(ok), config)).toBe(true);
  });

  it("HEAD 5xx 且 Range 5xx → 失败", async () => {
    expect(await verifyUrlLive("https://cdn.test/song.flac", makeFetch(fail))).toBe(false);
  });

  it("HEAD 5xx 但 Range 206/200 通过（Level 2 兜底）", async () => {
    const headFailRangeOk = makeFetch((_url, init) =>
      new Response(null, { status: init?.method === "GET" ? 206 : 502 })
    );
    expect(await verifyUrlLive("https://cdn.test/song.flac", headFailRangeOk)).toBe(true);
  });

  it("非 http(s) 或非法 URL → 失败", async () => {
    expect(await verifyUrlLive("ftp://cdn.test/song", makeFetch(ok))).toBe(false);
    expect(await verifyUrlLive("not a url", makeFetch(ok))).toBe(false);
  });

  it("Range 请求携带 bytes=0-1024", async () => {
    let seenRange: string | null = null;
    // HEAD 必须 5xx，才能走到 Level 2 的 Range GET
    const spyFetch = makeFetch((_url, init) => {
      if (init?.method === "GET") {
        seenRange = (init.headers as Record<string, string>)?.Range || null;
        return Promise.resolve(new Response(null, { status: 206 }));
      }
      return Promise.resolve(new Response(null, { status: 502 }));
    });
    await verifyUrlLive("https://cdn.test/song.flac", spyFetch);
    expect(seenRange).toBe("bytes=0-1024");
  });
});

describe("fetchLxUrl 端到端（真实源脚本 + 桩后端）", () => {
  it("后端返回直链 URL（不经 lx.request）且验活通过 → 返回 URL", async () => {
    const directUrl = "http://yinyue.haitangw.net/wy/wy.php?type=mp3&id=186016&level=exhigh";
    const fetchImpl = makeFetch((url) => {
      // 源脚本对直链后端不发请求；验活请求返回 200
      expect(url === directUrl || url.includes("haitangw") || url.includes("lerd") || url.includes("kxwa")).toBe(true);
      return new Response(null, { status: 200 });
    });

    const url = await fetchLxUrl({
      platform: "wy",
      musicInfo: { id: "186016", songmid: "186016", songId: "186016", rid: "186016", hash: "186016", copyrightId: "186016" },
      quality: "320k",
      env: {},
      fetchImpl,
      log: () => {},
    });
    expect(url).toBe(directUrl);
  });

  it("全部后端失败 → null（降级 GD 由调用方处理）", async () => {
    const fetchImpl = makeFetch(() => new Response("error", { status: 502 }));
    const url = await fetchLxUrl({
      platform: "wy",
      musicInfo: { id: "186016" },
      quality: "320k",
      env: { LX_TOTAL_TIMEOUT_MS: "1500", LX_BACKEND_TIMEOUT_MS: "300" },
      fetchImpl,
      log: () => {},
    });
    expect(url).toBeNull();
  });

  it("返回 URL 但验活失败 → null", async () => {
    // 直接注入一个总是返回直链的场景：wy 的 longqing/长青直链在所有 API 后端失败后返回
    const fetchImpl = makeFetch(() => new Response(null, { status: 502 }));
    const url = await fetchLxUrl({
      platform: "wy",
      musicInfo: { id: "186016" },
      quality: "320k",
      env: { LX_TOTAL_TIMEOUT_MS: "1500", LX_BACKEND_TIMEOUT_MS: "300" },
      fetchImpl,
      log: () => {},
    });
    expect(url).toBeNull();
  });

  it("LX_ENABLE=false → 直接返回 null（快速禁用）", async () => {
    // wrapper 不在此判断开关（proxy.ts 判断），这里验证禁用语义与 wrapper 解耦
    expect(isLxEnabled({ LX_ENABLE: "false" })).toBe(false);
  });
});

describe("预算控制（并行竞速替代：钳制 + 总预算）", () => {
  it("钳制后全链最坏耗时 ≈ TOTAL_TIMEOUT_MS 量级，远小于串行 100s", async () => {
    const fetchImpl = makeFetch(
      () => new Promise<Response>(() => {}) // 永不返回的后端
    );
    const start = Date.now();
    const url = await fetchLxUrl({
      platform: "wy",
      musicInfo: { id: "186016" },
      quality: "320k",
      env: { LX_TOTAL_TIMEOUT_MS: "1200", LX_BACKEND_TIMEOUT_MS: "200" },
      fetchImpl,
      log: () => {},
    });
    const elapsed = Date.now() - start;
    expect(url).toBeNull();
    // 总预算 1.2s + 1.5s 兜底余量
    expect(elapsed).toBeLessThan(3200);
  });
});
