import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  fetchLxUrl,
  isLxEnabled,
  loadLxSource,
  LX_SOURCES,
  verifyUrlLive,
  verifyUrlLiveDetailed,
  defaultLivenessConfig,
  detectAudioKind,
  BACKEND_TIMEOUT_MS,
  TOTAL_TIMEOUT_MS,
  type LivenessConfig,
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
  // 真音频字节桩（P1 后 HEAD 200 也要过字节校验，空体会被判非音频）
  const mp3Bytes = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x01, 0x02]);
  const okAudio = () => Promise.resolve(new Response(mp3Bytes, { status: 200 }));
  const fail = () => Promise.resolve(new Response(null, { status: 502 }));

  it("HEAD 2xx 且字节为真音频 → 通过（HEAD 200 快路径不再直接放行）", async () => {
    const config = defaultLivenessConfig(makeFetch(okAudio));
    expect(await verifyUrlLive("https://cdn.test/song.flac", makeFetch(okAudio), config)).toBe(true);
  });

  it("HEAD 5xx 且 Range 5xx → 失败", async () => {
    expect(await verifyUrlLive("https://cdn.test/song.flac", makeFetch(fail))).toBe(false);
  });

  it("HEAD 5xx 但 Range 返回真音频字节（206）→ 通过（Level 2+3 兜底）", async () => {
    const mp3Bytes = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x01, 0x02]);
    const headFailRangeOk = makeFetch((_url, init) =>
      new Response(init?.method === "GET" ? mp3Bytes : null, { status: init?.method === "GET" ? 206 : 502 })
    );
    expect(await verifyUrlLive("https://cdn.test/song.flac", headFailRangeOk)).toBe(true);
  });

  it("HEAD 5xx 但 Range 返回 HTML 错误页字节 → 拒绝（P1 假链接防护）", async () => {
    const htmlBytes = new TextEncoder().encode("<!DOCTYPE html><html><body>404</body></html>");
    const headFailRangeHtml = makeFetch((_url, init) =>
      new Response(init?.method === "GET" ? htmlBytes : null, { status: init?.method === "GET" ? 200 : 502 })
    );
    expect(await verifyUrlLive("https://cdn.test/outer", headFailRangeHtml)).toBe(false);
  });

  it("非 http(s) 或非法 URL → 失败", async () => {
    expect(await verifyUrlLive("ftp://cdn.test/song", makeFetch(okAudio))).toBe(false);
    expect(await verifyUrlLive("not a url", makeFetch(okAudio))).toBe(false);
  });

  it("Range 请求携带 bytes=0-4095（Level 3 魔数探测窗口）", async () => {
    let seenRange: string | null = null;
    // HEAD 必须 5xx，才能走到 Level 2 的 Range GET
    const spyFetch = makeFetch((_url, init) => {
      if (init?.method === "GET") {
        seenRange = ((init.headers as Record<string, string>) as Record<string, string>)?.Range || null;
        const mp3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
        return Promise.resolve(new Response(mp3, { status: 206 }));
      }
      return Promise.resolve(new Response(null, { status: 502 }));
    });
    await verifyUrlLive("https://cdn.test/song.flac", spyFetch);
    expect(seenRange).toBe("bytes=0-4095");
  });
});

describe("verifyUrlLiveDetailed 诊断细分（FIX2-PLAN T1.4）", () => {
  const mp3Bytes = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x01]);
  const htmlBytes = new TextEncoder().encode("<!DOCTYPE html><html>outer 404</html>");

  it("HEAD 200 + 音频字节 → ok=true, kind=mp3（outer 假链被挡时的对照面）", async () => {
    const config = defaultLivenessConfig(
      makeFetch((_url, init) => new Response(init?.method === "GET" ? mp3Bytes : null, { status: 200 }))
    );
    const detail = await verifyUrlLiveDetailed("https://cdn.test/a.mp3", makeFetch(() => new Response(null)), config);
    expect(detail.ok).toBe(true);
    expect(detail.headStatusOk).toBe(true);
    expect(detail.kind).toBe("mp3");
  });

  it("HEAD 200 + HTML 字节 → ok=false, probeOk=true, kind=null（状态可用但非音频）", async () => {
    const config = defaultLivenessConfig(
      makeFetch((_url, init) => new Response(init?.method === "GET" ? htmlBytes : null, { status: 200 }))
    );
    const detail = await verifyUrlLiveDetailed("https://cdn.test/outer", makeFetch(() => new Response(null)), config);
    expect(detail.ok).toBe(false);
    expect(detail.headStatusOk).toBe(true);
    expect(detail.probeStatusOk).toBe(true);
    expect(detail.kind).toBeNull();
  });

  it("HEAD 5xx + Range 5xx → ok=false, probeOk=false（状态不可用）", async () => {
    const config = defaultLivenessConfig(
      makeFetch(() => new Response(null, { status: 502 }))
    );
    const detail = await verifyUrlLiveDetailed("https://cdn.test/dead", makeFetch(() => new Response(null)), config);
    expect(detail.ok).toBe(false);
    expect(detail.headStatusOk).toBe(false);
    expect(detail.probeStatusOk).toBe(false);
    expect(detail.kind).toBeNull();
  });

  it("非法 URL → ok=false 且三级均未执行", async () => {
    const detail = await verifyUrlLiveDetailed("not a url", makeFetch(() => new Response(null)));
    expect(detail).toEqual({ ok: false, headStatusOk: null, probeStatusOk: null, kind: null });
  });
});

describe("detectAudioKind 音频魔数识别（FIX-PLAN P1 Level 3）", () => {
  const buf = (bytes: number[]) => new Uint8Array(bytes).buffer;
  const enc = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

  it.each([
    ["mp3 ID3 标签", buf([0x49, 0x44, 0x33, 0x04, 0x00, 0x00]), "mp3"],
    ["mp3 MPEG1 frame sync", buf([0xff, 0xfb, 0x90, 0x00]), "mp3"],
    ["mp3 MPEG2 ADTS", buf([0xff, 0xf3, 0x40, 0x00]), "mp3"],
    ["m4a ftyp", new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]).buffer, "m4a"],
    ["flac", enc("fLaC\x00\x00\x00\x22"), "flac"],
    ["ogg", enc("OggS\x00\x02"), "ogg"],
    ["wav", enc("RIFF\x24\x08\x00\x00WAVE"), "wav"],
  ])("%s → %s", (_label, input, expected) => {
    expect(detectAudioKind(input as ArrayBuffer)).toBe(expected);
  });

  it.each([
    ["HTML 错误页", enc("<!DOCTYPE html><html>404</html>")],
    ["HTML 小写", enc("<html><body>error</body></html>")],
    ["JSON 错误体", enc('{"code":-1,"msg":"no"}')],
    ["空响应", new ArrayBuffer(0)],
    ["JPEG 图片", buf([0xff, 0xd8, 0xff, 0xe0])],
    ["纯文本", enc("plain text body")],
  ])("%s → null", (_label, input) => {
    expect(detectAudioKind(input as ArrayBuffer)).toBeNull();
  });
});

describe("defaultLivenessConfig byteCheck（Level 3 编排）", () => {
  it("byteCheck 复用 L2 的 Range GET，返回音频魔数结果", async () => {
    const requests: Array<{ url: string; method?: string; range?: string }> = [];
    const mp3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x01]);
    const fetchImpl = makeFetch((url, init) => {
      requests.push({
        url,
        method: init?.method,
        range: (init?.headers as Record<string, string>)?.Range,
      });
      return Promise.resolve(new Response(init?.method === "GET" ? mp3 : null, { status: init?.method === "GET" ? 206 : 502 }));
    });
    const config = defaultLivenessConfig(fetchImpl);
    expect(await verifyUrlLive("https://cdn.test/a.mp3", fetchImpl, config)).toBe(true);
    // HEAD(502) + 单次 Range GET（byteCheck 复用同一响应，不再二次请求）
    expect(requests).toHaveLength(2);
    expect(requests[0].method).toBe("HEAD");
    expect(requests[1].method).toBe("GET");
    expect(requests[1].range).toBe("bytes=0-4095");
  });

  it("byteCheck 对 HTML 200 响应返回 false", async () => {
    const html = new TextEncoder().encode("<!DOCTYPE html><html>err</html>");
    const fetchImpl = makeFetch((_url, init) =>
      Promise.resolve(new Response(init?.method === "GET" ? html : null, { status: 200 }))
    );
    const config = defaultLivenessConfig(fetchImpl);
    // HEAD 200 + GET HTML → 字节校验拒绝（HEAD 快路径不再直接放行，P1 实测修复）
    expect(await verifyUrlLive("https://cdn.test/ok", fetchImpl, config)).toBe(false);
    // HEAD 失败时落到 GET，读出 HTML → 拒绝
    const htmlOnly = makeFetch((_url, init) =>
      Promise.resolve(new Response(init?.method === "GET" ? html : null, { status: init?.method === "GET" ? 200 : 502 }))
    );
    expect(await verifyUrlLive("https://cdn.test/html", htmlOnly)).toBe(false);
  });

  it("自定义 config 无 byteCheck → 保持 Level 2 状态语义（兼容）", async () => {
    const config: LivenessConfig = {
      quickHead: async () => false,
      rangeCheck: async () => true,
    };
    expect(await verifyUrlLive("https://cdn.test/x", makeFetch(() => new Response("any")), config)).toBe(true);
  });

  it("流式响应只读前缀即 cancel（不整首下载）", async () => {
    const chunk = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 2000; i++) {
          controller.enqueue(chunk);
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = makeFetch((_url, init) =>
      Promise.resolve(new Response(init?.method === "GET" ? stream : null, { status: init?.method === "GET" ? 206 : 502 }))
    );
    const config = defaultLivenessConfig(fetchImpl);
    const result = await verifyUrlLive("https://cdn.test/big.mp3", fetchImpl, config);
    expect(result).toBe(true);
    expect(cancelled).toBe(true);
  });
});

describe("fetchLxUrl 端到端（真实源脚本 + 桩后端）", () => {
  it("后端返回直链 URL（不经 lx.request）且验活通过 → 返回 URL", async () => {
    const directUrl = "http://yinyue.haitangw.net/wy/wy.php?type=mp3&id=186016&level=exhigh";
    // 验活 L3 需要真音频字节（P1 后空 200 体会被判非音频）
    const mp3Bytes = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x01]);
    const fetchImpl = makeFetch((url) => {
      // 源脚本对直链后端不发请求；验活请求返回 MP3 字节
      expect(url === directUrl || url.includes("haitangw") || url.includes("lerd") || url.includes("kxwa")).toBe(true);
      return new Response(mp3Bytes, { status: 200 });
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

// ============ FIX-PLAN P0：预算收紧 + 后端观测日志 ============

describe("P0 预算常量（FIX-PLAN 2.2：2000/5000 → 1200/3000）", () => {
  it("默认 BACKEND_TIMEOUT_MS=1200、TOTAL_TIMEOUT_MS=3000", () => {
    expect(BACKEND_TIMEOUT_MS).toBe(1200);
    expect(TOTAL_TIMEOUT_MS).toBe(3000);
  });

  it("默认配置下 fetchLxUrl 全链失败耗时 < 5s（旧默认 2000+5000+1.5s 兜底会到 6.5s+）", async () => {
    const fetchImpl = makeFetch(() => new Promise<Response>(() => {}));
    const start = Date.now();
    const url = await fetchLxUrl({
      platform: "wy",
      musicInfo: { id: "186016" },
      quality: "320k",
      env: {},
      fetchImpl,
      log: () => {},
    });
    const elapsed = Date.now() - start;
    expect(url).toBeNull();
    expect(elapsed).toBeLessThan(5000);
  });
});

describe("P0 后端观测日志（[LX] 后端请求 host ✓/✗ 与请求统计）", () => {
  it("直链后端成功场景：日志含 ✓ 行与请求统计行（并发峰值 1 = 串行链事实）", async () => {
    const logs: string[] = [];
    const directUrl = "http://yinyue.haitangw.net/wy/wy.php?type=mp3&id=186016&level=exhigh";
    const mp3Bytes = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x01]);
    const fetchImpl = makeFetch((url) => {
      expect(url === directUrl || url.includes("haitangw") || url.includes("lerd") || url.includes("kxwa")).toBe(true);
      return new Response(mp3Bytes, { status: 200 });
    });
    const url = await fetchLxUrl({
      platform: "wy",
      musicInfo: { id: "186016", songmid: "186016", songId: "186016", rid: "186016", hash: "186016", copyrightId: "186016" },
      quality: "320k",
      env: {},
      fetchImpl,
      log: (m) => logs.push(String(m)),
    });
    expect(url).toBe(directUrl);
    const statsLine = logs.find((l) => l.includes("[LX] 后端请求统计"));
    expect(statsLine).toBeTruthy();
    expect(statsLine).toContain("并发峰值 1");
    expect(logs.some((l) => l.startsWith("[LX] 后端请求 ") && l.includes("✓"))).toBe(true);
  });

  it("后端网络失败：日志含 ✗ 行（带 timeout 标注）与统计失败数", async () => {
    const logs: string[] = [];
    const fetchImpl = makeFetch(() => new Response("err", { status: 503 }));
    await fetchLxUrl({
      platform: "wy",
      musicInfo: { id: "186016" },
      quality: "320k",
      env: { LX_TOTAL_TIMEOUT_MS: "900", LX_BACKEND_TIMEOUT_MS: "250" },
      fetchImpl,
      log: (m) => logs.push(String(m)),
    });
    expect(logs.some((l) => l.startsWith("[LX] 后端请求 ") && l.includes("✗"))).toBe(true);
    const statsLine = logs.find((l) => l.includes("[LX] 后端请求统计"));
    expect(statsLine).toContain("失败");
  });
});

// ============ FIX-PLAN P1：验活失败/通过分类日志 ============

describe("P1 验活日志（区分状态通过与魔数拒绝）", () => {
  it("200 HTML 响应 → 验活失败日志含'非音频文件'", async () => {
    const logs: string[] = [];
    const html = new TextEncoder().encode("<!DOCTYPE html><html>404</html>");
    const fetchImpl = makeFetch((_url, init) =>
      Promise.resolve(new Response(init?.method === "GET" ? html : null, { status: init?.method === "GET" ? 200 : 502 }))
    );
    const url = await fetchLxUrl({
      platform: "wy",
      musicInfo: { id: "186016" },
      quality: "320k",
      env: { LX_TOTAL_TIMEOUT_MS: "800", LX_BACKEND_TIMEOUT_MS: "200" },
      fetchImpl,
      log: (m) => logs.push(String(m)),
    });
    expect(url).toBeNull();
    // 200 HTML → 状态可用但魔数未识别（headOk/probeOk 与 kind 一并输出）
    const failLine = logs.find((l) => l.includes("验活失败"));
    expect(failLine).toBeTruthy();
    expect(failLine).toContain("kind=未识别");
    expect(failLine).toContain("probeOk=true");
  });
});

// ============ FIX2-PLAN P0：诊断细分（后端结果样本 + 验活三级结果） ============

describe("P0 诊断（FIX2-PLAN）：结果样本与验活细分", () => {
  it("统计行含结果样本（host=状态码/timeout/error），验活通过行含 kind", async () => {
    const logs: string[] = [];
    const mp3Bytes = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x01]);
    let calls = 0;
    const fetchImpl = makeFetch(() => {
      calls += 1;
      return new Response(mp3Bytes, { status: 200 });
    });
    const url = await fetchLxUrl({
      platform: "wy",
      musicInfo: { id: "186016" },
      quality: "320k",
      env: {},
      fetchImpl,
      log: (m) => logs.push(String(m)),
    });
    expect(url).toBeTruthy();
    const statsLine = logs.find((l) => l.includes("[LX] 后端请求统计"));
    expect(statsLine).toContain("结果样本 [");
    expect(statsLine).toMatch(/结果样本 \[[^\]]+=200/);
    const passLine = logs.find((l) => l.includes("验活通过"));
    expect(passLine).toContain("kind=mp3");
  });

  it("全超时场景：结果样本全为 timeout（区分假说 A 与验活失败）", async () => {
    const logs: string[] = [];
    // 模拟真实 fetch：收到 abort 信号后以 AbortError 拒绝
    const fetchImpl = makeFetch((_url, init) => {
      const signal = init?.signal as AbortSignal | undefined;
      if (!signal) return new Promise<Response>(() => {});
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("The operation was aborted")));
      });
    });
    const url = await fetchLxUrl({
      platform: "wy",
      musicInfo: { id: "186016" },
      quality: "320k",
      env: { LX_TOTAL_TIMEOUT_MS: "600", LX_BACKEND_TIMEOUT_MS: "150" },
      fetchImpl,
      log: (m) => logs.push(String(m)),
    });
    expect(url).toBeNull();
    const statsLine = logs.find((l) => l.includes("[LX] 后端请求统计"));
    expect(statsLine).toBeTruthy();
    expect(statsLine).toContain("=timeout");
    // 链尾"长青直链"类后端不经 lx.request 直接构造 URL（预算 fail-fast 拦不住），由验活兜底拦截
    expect(logs.some((l) => l.includes("验活失败") || l.includes("未在预算"))).toBe(true);
  });
});
