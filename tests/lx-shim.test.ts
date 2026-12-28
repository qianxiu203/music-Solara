import { describe, expect, it, vi } from "vitest";
import { LxShim, createLxShim, md5Hex, EVENT_NAMES, aes128EcbEncrypt } from "../functions/lib/lx-shim";
import { createCipheriv, createHash } from "node:crypto";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("LxShim 基础协议", () => {
  it("on('request') 注册处理器，handleMusicUrlRequest 以 LX 协议调用", async () => {
    const shim = createLxShim(async () => jsonResponse({}));
    const calls: Array<{ action: string; source: string; info: Record<string, unknown> }> = [];
    shim.on(EVENT_NAMES.request, async (data: { action: string; source: string; info: Record<string, unknown> }) => {
      calls.push(data);
      return { url: "http://example.test/song.mp3" };
    });

    const result = await shim.handleMusicUrlRequest("wy", { songmid: "186016" }, "320k");
    expect(result.url).toBe("http://example.test/song.mp3");
    expect(calls).toEqual([
      { action: "musicUrl", source: "wy", info: { musicInfo: { songmid: "186016" }, type: "320k" } },
    ]);
  });

  it("handler 返回纯 URL 字符串（LX 协议实测形状）→ 归一为 { url }", async () => {
    const shim = createLxShim(async () => jsonResponse({}));
    shim.on(EVENT_NAMES.request, async () => "http://example.test/song.mp3");
    const result = await shim.handleMusicUrlRequest("wy", { songmid: "186016" }, "320k");
    expect(result).toEqual({ url: "http://example.test/song.mp3" });
  });

  it("send('inited') 记录初始化信息", () => {
    const shim = createLxShim(async () => jsonResponse({}));
    shim.send(EVENT_NAMES.inited, { status: true, sources: { wy: { qualitys: ["128k"] } } });
    expect(shim.initedPayload?.status).toBe(true);
    expect(Object.keys(shim.initedPayload?.sources || {})).toEqual(["wy"]);
  });

  it("未注册 handler 时 handleMusicUrlRequest 抛错", async () => {
    const shim = createLxShim(async () => jsonResponse({}));
    await expect(shim.handleMusicUrlRequest("wy", {}, "320k")).rejects.toThrow("未初始化");
  });
});

describe("lx.request 契约", () => {
  it("回调形态：callback(error=null, {statusCode, body})", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ code: 200, url: "http://a.test/x.mp3" }));
    const shim = createLxShim(fetchImpl as unknown as typeof fetch);

    await new Promise<void>((resolve) => {
      shim.request("http://api.test/url", { method: "GET", timeout: 1000 }, (error, response) => {
        expect(error).toBeNull();
        expect(response?.statusCode).toBe(200);
        expect(typeof response?.body).toBe("string");
        expect(JSON.parse(String(response?.body))).toEqual({ code: 200, url: "http://a.test/x.mp3" });
        resolve();
      });
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      "http://api.test/url",
      expect.objectContaining({ method: "GET" })
    );
  });

  it("网络错误：callback(error, undefined)", async () => {
    const shim = createLxShim(async () => {
      throw new Error("boom");
    });
    await new Promise<void>((resolve) => {
      shim.request("http://api.test/x", {}, (error, response) => {
        expect(error).toBeInstanceOf(Error);
        expect(error?.message).toBe("boom");
        expect(response).toBeUndefined();
        resolve();
      });
    });
  });

  it("POST body 透传", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: 1 }));
    const shim = createLxShim(fetchImpl as unknown as typeof fetch);
    await new Promise<void>((resolve) => {
      shim.request(
        "http://api.test/post",
        { method: "POST", body: "a=1&b=2", headers: { "X-Test": "1" } },
        () => resolve()
      );
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://api.test/post",
      expect.objectContaining({ method: "POST", body: "a=1&b=2" })
    );
  });

  it("单请求超时被钳制到 maxRequestTimeoutMs", async () => {
    const fetchImpl = vi.fn(
      (_url, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })
    );
    const shim = createLxShim(fetchImpl as unknown as typeof fetch, { maxRequestTimeoutMs: 50 });
    const start = Date.now();
    await new Promise<void>((resolve) => {
      shim.request("http://slow.test/x", { timeout: 5000 }, (error) => {
        expect(error).toBeInstanceOf(Error);
        expect(Date.now() - start).toBeLessThan(400);
        resolve();
      });
    });
  });

  it("总预算耗尽后 fail-fast：后续 request 立即报错且不发网络请求", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}));
    const shim = createLxShim(fetchImpl as unknown as typeof fetch);

    // handler 挂起期间预算保持生效（finally 清零只发生在 handler 结束后）
    let releaseHandler: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    const handler = vi.fn(async () => {
      await gate;
      // 源脚本（yinyueyuan v1.0.5）返回纯 URL 字符串
      return "http://late.test/x.mp3";
    });
    shim.on(EVENT_NAMES.request, handler);

    const handlePromise = shim.handleMusicUrlRequest("wy", {}, "320k", { budgetMs: 15 });
    // 等总预算耗尽，此时 handler 仍挂起、预算未清零
    await new Promise((r) => setTimeout(r, 40));
    await new Promise<void>((resolve) => {
      shim.request("http://api.test/late", {}, (error) => {
        expect(error?.message).toContain("预算");
        resolve();
      });
    });
    expect(fetchImpl).not.toHaveBeenCalled();

    // handler 结束后预算清零：结果归一为 { url }，且后续 request 不再 fail-fast
    releaseHandler!();
    await expect(handlePromise).resolves.toEqual({ url: "http://late.test/x.mp3" });
    await new Promise<void>((resolve) => {
      shim.request("http://api.test/after", {}, (error) => {
        expect(error).toBeNull();
        resolve();
      });
    });
  });
});

describe("md5 纯 JS 实现", () => {
  it.each([
    "",
    "test",
    "186016",
    "你好世界",
    "6C1F-53W0-GRKI-EVFG" + "186016" + "salt",
  ])("md5(%j) 与 node:crypto 一致", (input) => {
    expect(md5Hex(input)).toBe(createHash("md5").update(input).digest("hex"));
  });
});

describe("请求统计与后端日志（FIX-PLAN P0 观测）", () => {
  it("handleMusicUrlRequest 期间统计请求数/失败数/并发峰值，并逐请求打日志", async () => {
    const logs: string[] = [];
    const fetchImpl = vi.fn(async (_url, init?: RequestInit) => {
      // 并发窗口：两个重叠请求 → maxInFlight 应为 2
      await new Promise((r) => setTimeout(r, init?.method === "POST" ? 20 : 5));
      return jsonResponse({ ok: 1 });
    });
    const shim = createLxShim(fetchImpl as unknown as typeof fetch, { log: (m) => logs.push(m) });
    shim.on(EVENT_NAMES.request, async () => {
      await Promise.all([
        shim.request("http://api.test/a", {}, () => {}),
        shim.request("http://api.test/b", { method: "POST" }, () => {}),
      ]);
      return "http://example.test/song.mp3";
    });
    shim.resetRequestStats();
    await shim.handleMusicUrlRequest("wy", {}, "320k");
    expect(shim.requestCount).toBe(2);
    expect(shim.failedRequestCount).toBe(0);
    expect(shim.maxInFlightRequests).toBe(2);
    expect(logs.filter((l) => l.includes("[LX] 后端请求 api.test ✓"))).toHaveLength(2);
  });

  it("失败请求计入 failedRequestCount 且日志带 ✗", async () => {
    const logs: string[] = [];
    const fetchImpl = vi.fn(async () => {
      throw new Error("boom");
    });
    const shim = createLxShim(fetchImpl as unknown as typeof fetch, { log: (m) => logs.push(m) });
    shim.on(EVENT_NAMES.request, async () => {
      await shim.request("http://api.test/fail", {}, () => {}).catch(() => {});
      return "http://example.test/song.mp3";
    });
    shim.resetRequestStats();
    await shim.handleMusicUrlRequest("wy", {}, "320k");
    expect(shim.requestCount).toBe(1);
    expect(shim.failedRequestCount).toBe(1);
    expect(logs.some((l) => l.includes("[LX] 后端请求 api.test ✗") && l.includes("boom"))).toBe(true);
  });

  it("非 2xx 上游响应计入失败数", async () => {
    const logs: string[] = [];
    const fetchImpl = vi.fn(async () => new Response("err", { status: 502 }));
    const shim = createLxShim(fetchImpl as unknown as typeof fetch, { log: (m) => logs.push(m) });
    shim.on(EVENT_NAMES.request, async () => {
      await shim.request("http://api.test/502", {}, () => {}).catch(() => {});
      return "http://example.test/song.mp3";
    });
    shim.resetRequestStats();
    await shim.handleMusicUrlRequest("wy", {}, "320k");
    expect(shim.failedRequestCount).toBe(1);
    expect(logs.some((l) => l.includes("✗ HTTP 502"))).toBe(true);
  });

  it("resetRequestStats 清零统计", () => {
    const shim = createLxShim(async () => jsonResponse({}));
    shim.resetRequestStats();
    expect(shim.requestCount).toBe(0);
    expect(shim.failedRequestCount).toBe(0);
    expect(shim.maxInFlightRequests).toBe(0);
  });
});

describe("recentRequestOutcomes 结果样本（FIX2-PLAN P0 诊断）", () => {
  it("2xx 记录 host=状态码，非 2xx 记录状态码，网络错误记录 error，超时记录 timeout", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("ok")) return jsonResponse({ ok: 1 });
      if (u.includes("bad")) return new Response("err", { status: 403 });
      if (u.includes("dead")) throw new Error("connection refused");
      throw new Error("The operation was aborted");
    });
    const shim = createLxShim(fetchImpl as unknown as typeof fetch);
    shim.on(EVENT_NAMES.request, async () => {
      await shim.request("http://a.test/ok", {}, () => {});
      await shim.request("http://b.test/bad", {}, () => {}).catch(() => {});
      await shim.request("http://c.test/dead", {}, () => {}).catch(() => {});
      await shim.request("http://d.test/slow", { timeout: 50 }, () => {}).catch(() => {});
      return "http://example.test/song.mp3";
    });
    shim.resetRequestStats();
    await shim.handleMusicUrlRequest("wy", {}, "320k");
    expect(shim.recentRequestOutcomes).toEqual([
      "a.test=200",
      "b.test=403",
      "c.test=error",
      "d.test=timeout",
    ]);
  });

  it("resetRequestStats 同时清空结果样本", async () => {
    const shim = createLxShim(async () => jsonResponse({}));
    shim.on(EVENT_NAMES.request, async () => {
      await shim.request("http://a.test/ok", {}, () => {});
      return "http://example.test/song.mp3";
    });
    shim.resetRequestStats();
    await shim.handleMusicUrlRequest("wy", {}, "320k");
    expect(shim.recentRequestOutcomes.length).toBe(1);
    shim.resetRequestStats();
    expect(shim.recentRequestOutcomes).toEqual([]);
  });

  it("代际隔离：reset 后迟到的旧代际完成不计入新调用统计（FIX2-PLAN P1）", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("hang")) {
        await firstGate;
        return new Response("late", { status: 200 });
      }
      return jsonResponse({ ok: 1 });
    });
    const shim = createLxShim(fetchImpl as unknown as typeof fetch, { log: () => {} });
    const firstDone = (async () => {
      await shim.request("http://old.test/hang", {}, () => {});
    })();
    // 旧请求仍在飞：reset 开启新代际
    shim.resetRequestStats();
    await shim.request("http://new.test/ok", {}, () => {});
    expect(shim.requestCount).toBe(1);
    expect(shim.recentRequestOutcomes).toEqual(["new.test=200"]);
    releaseFirst();
    await firstDone.catch(() => {});
    // 迟到完成不得污染新代际
    expect(shim.requestCount).toBe(1);
    expect(shim.failedRequestCount).toBe(0);
    expect(shim.recentRequestOutcomes).toEqual(["new.test=200"]);
  });
});

describe("LxShim.utils", () => {
  it("utils.crypto.md5 暴露给沙箱 api", () => {
    const shim = new LxShim(async () => jsonResponse({}));
    const api = shim.api as unknown as {
      utils: { crypto: { md5: (v: string) => string } };
    };
    expect(api.utils.crypto.md5("test")).toBe(createHash("md5").update("test").digest("hex"));
  });

  it("utils.buffer.bufToString 支持 hex（allinone wy eapi 用）", () => {
    const shim = new LxShim(async () => jsonResponse({}));
    const api = shim.api as unknown as {
      utils: { buffer: { bufToString: (b: Uint8Array, e?: string) => string } };
    };
    expect(api.utils.buffer.bufToString(new Uint8Array([0xde, 0xad, 0x00, 0x01]), "hex")).toBe("dead0001");
  });
});

describe("aes128EcbEncrypt（allinone wy 官方 eapi 依赖）", () => {
  it("FIPS-197 附录 C.1 单块向量命中", () => {
    // key=000102…0f, plain=00112233…ff → 69c4e0d86a7b0430d8cdb78070b4c55a
    const key = Uint8Array.from({ length: 16 }, (_, i) => i);
    const plain = Uint8Array.from({ length: 16 }, (_, i) => i * 0x11);
    const out = aes128EcbEncrypt(plain, key);
    expect(out.length).toBe(32); // 1 块密文 + 1 块 PKCS7 填充（0x10 × 16）
    expect(
      Array.from(out.slice(0, 16))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
    ).toBe("69c4e0d86a7b0430d8cdb78070b4c55a");
  });

  it("多块数据与 Node createCipheriv(aes-128-ecb, PKCS7) 逐字节一致", () => {
    const key = Buffer.from("e82ckenh8dichen8", "utf8"); // 网易 eapi 固定密钥
    const plain = Buffer.from(
      'nobody/api/song/enhance/player/url/use{"ids":"[190072]"}md5forencrypt-36cd479b6b5-xxxx',
      "utf8"
    );
    const cipher = createCipheriv("aes-128-ecb", key, null);
    const expected = Buffer.concat([cipher.update(plain), cipher.final()]);
    const out = aes128EcbEncrypt(new Uint8Array(plain), new Uint8Array(key));
    expect(Buffer.from(out).toString("hex")).toBe(expected.toString("hex"));
  });

  it("非 16 字节密钥拒绝", () => {
    expect(() => aes128EcbEncrypt(new Uint8Array(4), new Uint8Array(15))).toThrow("16 字节");
  });
});
