/**
 * pdone allinone 换源测试（ALLINONE 方案）：
 * 固定文件溯源/嵌入一致性、多源登记与归属恢复、resolveSourceKey 回滚开关、
 * wy 官方 eapi 端到端（aesEncrypt 参数加密在测试内解密复核）、审计禁词回归。
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createDecipheriv, createHash } from "node:crypto";
import {
  fetchLxUrl,
  isLxEnabled,
  loadLxSource,
  LX_SOURCES,
  resolveSourceKey,
  DEFAULT_LX_SOURCE,
} from "../functions/lib/lx-source-wrapper";
import { LX_SOURCE_FILES } from "../functions/lib/lx-source-embed";
import { JIARU_SOURCE_KEY, PDONE_SOURCE_KEY } from "../functions/lib/lx-source-keys";

const REPO_ROOT = join(__dirname, "..");
const PDONE_FILE = "lx-source-pdone-allinone-v1.0.0-20261228.js";
const UPSTREAM_SHA256 = "6a967cc7cdccf99c3b9f398a9926ac8fe0a484664c2cbca45918a550a3aa56cc";
const UPSTREAM_BYTES = 55581;
/** 上游 eapi 加密密钥（公开的网易云官方客户端密钥） */
const EAPI_KEY = "e82ckenh8dichen8";

function makeFetch(
  responder: (url: string, init?: RequestInit) => Response | Promise<Response>
): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(responder(String(input), init))) as typeof fetch;
}

const MP3_BYTES = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x01]);

describe("固定源文件溯源与嵌入一致性（ALLINONE 方案 2.1）", () => {
  // 字节语义比对（文件含中文注释，字符串长度 ≠ 字节长度）
  const onDiskBytes = readFileSync(join(REPO_ROOT, "functions/lib", PDONE_FILE));
  const onDisk = onDiskBytes.toString("utf8");
  const headerBytes = 866; // /* ... */ 来源注释（含结尾 */\n），863-865 为 " */\n"

  it("LX_SOURCES 登记 pdone_allinone（版本/文件/平台/音质）", () => {
    const entry = LX_SOURCES.pdone_allinone;
    expect(entry).toBeTruthy();
    expect(entry.version).toBe("v1.0.0-20261228");
    expect(entry.file).toBe(PDONE_FILE);
    expect(entry.supportedPlatforms).toEqual(["wy", "tx", "kw", "kg", "mg"]);
    expect(entry.supportedQualities).toEqual(["128k", "320k", "flac"]);
  });

  it("嵌入常量与仓库文件逐字节一致", () => {
    expect(LX_SOURCE_FILES[PDONE_FILE]).toBe(onDisk);
  });

  it("仓库文件剥去头部注释后与上游逐字节一致（SHA-256 复核）", () => {
    const body = onDiskBytes.subarray(headerBytes);
    expect(body.length).toBe(UPSTREAM_BYTES);
    const sha256 = createHash("sha256").update(body).digest("hex");
    expect(sha256).toBe(UPSTREAM_SHA256);
  });

  it("头部注释记录来源 URL/commit/SHA-256/字节数", () => {
    const header = onDiskBytes.subarray(0, headerBytes).toString("utf8");
    expect(header).toContain("raw.githubusercontent.com/pdone/lx-music-source/d078706ccc26956d9141044c6e5195ba8e833958");
    expect(header).toContain(UPSTREAM_SHA256);
    expect(header).toContain(String(UPSTREAM_BYTES));
  });
});

describe("静态安全审计禁词回归（ALLINONE 方案 2.2）", () => {
  // 只扫脚本代码本体：跳过仓库来源注释与上游元数据 JSDoc（注释不可执行；
  // 代码级禁词为零 + 头部/文档审计见 BUILD_NOTES.md）
  const onDisk = readFileSync(join(REPO_ROOT, "functions/lib", PDONE_FILE), "utf8");
  const codeStart = onDisk.indexOf("(function");
  const body = onDisk.slice(codeStart);
  expect(codeStart).toBeGreaterThan(0);

  it("无动态执行/进程/浏览器/远程拉取痕迹", () => {
    const forbidden = [
      /eval\s*\(/,
      /new\s+Function/,
      /Function\s*\(\s*["']/,
      /require\s*\(/,
      /\bimport\s*\(/,
      /child_process/,
      /\bprocess\s*\./,
      /WebSocket/,
      /XMLHttpRequest/,
      /document\s*\./,
      /\bwindow\s*\./,
      /localStorage/,
      /WebAssembly/,
      /gdstudio/i,
      /\bjuhe\b/i,
      /fishApi/i,
    ];
    for (const pattern of forbidden) {
      expect(pattern.test(body), `禁词命中: ${pattern}`).toBe(false);
    }
  });

  it("无运行时源代码拉取（github 仅允许出现在元数据注释中）", () => {
    expect(/github/.test(body)).toBe(false);
  });
});

describe("多源登记与归属恢复（ALLINONE 方案 5.3）", () => {
  it("module-pdone 导入后：pdone 登记 inited 成功、活动归属恢复 jiaru1、单例共享", async () => {
    const mod = await import("../functions/lib/lx-source-module-pdone");
    const jiaruMod = await import("../functions/lib/lx-source-module");

    // 同一垫片实例（无双重 shim）
    expect(mod.pdoneSourceShim).toBe(jiaruMod.lxSourceShim);
    expect((globalThis as { lx?: unknown }).lx).toBeDefined();

    // pdone 登记：handler + 成功 inited，平台恰为 5 个且无 flac24bit
    const registration = mod.pdoneSourceShim.getSourceRegistration(PDONE_SOURCE_KEY);
    expect(registration).not.toBeNull();
    expect(typeof registration?.requestHandler).toBe("function");
    expect(registration?.initedPayload?.status).toBe(true);
    const platforms = Object.keys(registration?.initedPayload?.sources || {});
    expect([...platforms].sort()).toEqual(["kg", "kw", "mg", "tx", "wy"]);
    for (const platform of platforms) {
      const qualitys = registration?.initedPayload?.sources?.[platform]?.qualitys || [];
      expect(qualitys).toContain("128k");
      expect(qualitys).not.toContain("flac24bit");
    }

    // 归属恢复：源脚本顶层执行结束后活动归属回到 jiaru1
    expect(mod.pdoneSourceShim.activeSourceKey).toBe(JIARU_SOURCE_KEY);
  });

  it("双源共存：jiaru1 与 pdone 各自登记互不覆盖", async () => {
    await import("../functions/lib/lx-source-module-pdone");
    const shim = (await import("../functions/lib/lx-source-module")).lxSourceShim;
    const jiaru = shim.getSourceRegistration(JIARU_SOURCE_KEY);
    const pdone = shim.getSourceRegistration(PDONE_SOURCE_KEY);
    expect(jiaru).not.toBeNull();
    expect(pdone).not.toBeNull();
    expect(jiaru?.requestHandler).not.toBe(pdone?.requestHandler);
    // jiaru1 含 qs 平台（六平台），pdone 恰五平台（区分两份 inited）
    const jiaruPlatforms = Object.keys(jiaru?.initedPayload?.sources || {});
    expect(jiaruPlatforms).toContain("qs");
  });
});

describe("resolveSourceKey 与回滚开关（ALLINONE 方案 5.4/6）", () => {
  it("未设置 LX_SOURCE → 默认 pdone_allinone", () => {
    expect(DEFAULT_LX_SOURCE).toBe("pdone_allinone");
    expect(resolveSourceKey({})).toBe("pdone_allinone");
    expect(resolveSourceKey(undefined)).toBe("pdone_allinone");
  });

  it("已知 key 大小写不敏感归一", () => {
    expect(resolveSourceKey({ LX_SOURCE: "JIARU1_Yinyueyuan" })).toBe("jiaru1_yinyueyuan");
    expect(resolveSourceKey({ LX_SOURCE: " PDONE_ALLINONE " })).toBe("pdone_allinone");
  });

  it("未知 key → null 且安全禁用（不静默回退默认源）", () => {
    expect(resolveSourceKey({ LX_SOURCE: "unknown_source" })).toBeNull();
    expect(isLxEnabled({ LX_SOURCE: "unknown_source" })).toBe(false);
  });

  it("disabled 语义保持", () => {
    expect(isLxEnabled({ LX_SOURCE: "disabled" })).toBe(false);
    expect(isLxEnabled({ LX_ENABLE: "false" })).toBe(false);
    expect(isLxEnabled({ LX_SOURCE: "pdone_allinone" })).toBe(true);
    expect(isLxEnabled({ LX_SOURCE: "jiaru1_yinyueyuan" })).toBe(true);
  });

  it("pdone_allinone 可经 loadLxSource 加载（版本与平台来自真实 inited）", async () => {
    const result = await loadLxSource(
      "pdone_allinone",
      {},
      makeFetch(() => new Response("", { status: 599 })),
      () => {}
    );
    expect(result).not.toBeNull();
    expect(result?.version).toBe("v1.0.0-20261228");
    expect(result?.initedPlatforms.sort()).toEqual(["kg", "kw", "mg", "tx", "wy"]);
  });
});

describe("fetchLxUrl 端到端（pdone + wy 官方 eapi，桩后端）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("wy 320k：eapi 请求参数加密正确（测试内解密复核），验活通过返回直链", async () => {
    const directUrl = "http://m801.music.126.net/20261228/test/song.mp3";
    const eapiCalls: Array<{ url: string; init?: RequestInit }> = [];

    const fetchImpl = makeFetch((url, init) => {
      if (url.startsWith("https://interface3.music.163.com/")) {
        eapiCalls.push({ url, init });
        return new Response(
          JSON.stringify({ code: 200, data: [{ id: 190072, url: directUrl, code: 200, level: "exhigh" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      // 验活探测：HEAD 快路径 + Range GET 魔数
      if (init?.method === "HEAD") {
        return new Response(null, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
      }
      return new Response(MP3_BYTES, {
        status: 206,
        headers: { "Content-Range": `bytes 0-${MP3_BYTES.length - 1}/99999999`, "Content-Type": "audio/mpeg" },
      });
    });

    const url = await fetchLxUrl({
      sourceKey: "pdone_allinone",
      platform: "wy",
      musicInfo: { id: "190072", songmid: "190072", songId: "190072", rid: "190072", hash: "190072", copyrightId: "190072" },
      quality: "320k",
      env: {},
      fetchImpl,
      log: () => {},
    });
    expect(url).toBe(directUrl);
    expect(eapiCalls.length).toBeGreaterThanOrEqual(1);

    // eapi 请求形态（src/providers/wy.js buildWyEapi 调用侧）
    const call = eapiCalls[0];
    expect(call.url).toBe("https://interface3.music.163.com/eapi/song/enhance/player/url/v1");
    expect(call.init?.method).toBe("POST");
    const requestHeaders = new Headers(call.init?.headers);
    expect(requestHeaders.get("User-Agent")).toContain("NeteaseMusicDesktop");
    expect(requestHeaders.get("Cookie")).toContain("os=pc");

    // params 为大写 hex，AES-128-ECB 解密还原明文并复核 eapi 摘要
    const body = String(call.init?.body || "");
    const match = body.match(/^params=([0-9A-F]+)$/);
    expect(match).toBeTruthy();
    expect(match![1].length % 32).toBe(0);
    const decipher = createDecipheriv("aes-128-ecb", EAPI_KEY, Buffer.alloc(0));
    const plain = Buffer.concat([decipher.update(Buffer.from(match![1], "hex")), decipher.final()]).toString("utf8");
    const m = plain.match(/^(\/api\/song\/enhance\/player\/url\/v1)-36cd479b6b5-(\{.*\})-36cd479b6b5-([0-9a-f]{32})$/);
    expect(m).toBeTruthy();
    const payload = JSON.parse(m![2]) as { ids: string; level: string; encodeType: string };
    // ids 由脚本拼接：'[' + String(id) + ']'（数字形态，无引号）
    expect(payload.ids).toBe("[190072]");
    expect(payload.level).toBe("exhigh");
    expect(payload.encodeType).toBe("flac");
    // eapi 摘要 = md5('nobody' + path + 'use' + text + 'md5forencrypt')
    const digest = createHash("md5")
      .update("nobody/api/song/enhance/player/url/v1use" + m![2] + "md5forencrypt")
      .digest("hex");
    expect(digest).toBe(m![3]);
  });

  it("wy 128k：eapi level=standard", async () => {
    const directUrl = "http://m701.music.126.net/20261228/test/low.mp3";
    let capturedPayload = "";
    const fetchImpl = makeFetch((url, init) => {
      if (url.startsWith("https://interface3.music.163.com/")) {
        capturedPayload = String(init?.body || "");
        return new Response(JSON.stringify({ code: 200, data: [{ url: directUrl, code: 200 }] }), { status: 200 });
      }
      if (init?.method === "HEAD") return new Response(null, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
      return new Response(MP3_BYTES, {
        status: 206,
        headers: { "Content-Range": `bytes 0-${MP3_BYTES.length - 1}/99999999` },
      });
    });
    const url = await fetchLxUrl({
      sourceKey: "pdone_allinone",
      platform: "wy",
      musicInfo: { id: "190072", songmid: "190072" },
      quality: "128k",
      env: {},
      fetchImpl,
      log: () => {},
    });
    expect(url).toBe(directUrl);
    const hex = capturedPayload.replace(/^params=/, "");
    const decipher = createDecipheriv("aes-128-ecb", EAPI_KEY, Buffer.alloc(0));
    const plain = Buffer.concat([decipher.update(Buffer.from(hex, "hex")), decipher.final()]).toString("utf8");
    expect(plain).toContain('"level":"standard"');
  });

  it("全部后端失败 → null（网易兜底由调用方处理）", async () => {
    const fetchImpl = makeFetch(() => new Response("error", { status: 502 }));
    const url = await fetchLxUrl({
      sourceKey: "pdone_allinone",
      platform: "wy",
      musicInfo: { id: "190072" },
      quality: "320k",
      env: { LX_TOTAL_TIMEOUT_MS: "1500", LX_BACKEND_TIMEOUT_MS: "300" },
      fetchImpl,
      log: () => {},
    });
    expect(url).toBeNull();
  });
});
