/**
 * proxy 层取链诊断注入测试（FIX2-PLAN P0）：
 * types=url 响应必须带回 diag 行，能在预览环境区分假说 A/B/C。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequest } from "../functions/proxy";

const OUTER_URL = "https://music.163.com/song/media/outer/url?id=186016";

function stubFetch(
  routes: Array<{
    match: RegExp;
    respond: (input?: string | URL | Request, init?: RequestInit) => Promise<Response> | Response;
  }>
): void {
  const impl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    for (const route of routes) {
      if (route.match.test(url)) {
        return Promise.resolve(route.respond(input, init));
      }
    }
    return Promise.reject(new Error(`no route for ${url}`));
  };
  vi.stubGlobal("fetch", impl);
}

function makeRequest(query: string): Request {
  return new Request(`https://preview.test/proxy?${query}`);
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const MP3_BYTES = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x01]);

describe("types=url 诊断注入（假说区分）", () => {
  it("LX 被禁用 + 网易兜底 outer 验活通过 → 200 带 diag 标记禁用原因（假说 B 通道）", async () => {
    stubFetch([
      {
        match: /song\/detail/,
        respond: () => new Response(JSON.stringify({ songs: [{ id: 186016 }] }), { status: 200 }),
      },
      { match: /song\/media\/outer/, respond: () => new Response(MP3_BYTES, { status: 200 }) },
    ]);
    const response = await onRequest({
      request: makeRequest("types=url&source=netease&id=186016&br=320"),
      env: { LX_ENABLE: "false" },
    });
    expect(response.status).toBe(200);
    const data = await readJson(response);
    expect(data.url).toBe(OUTER_URL);
    const diag = data.diag as string[];
    expect(Array.isArray(diag)).toBe(true);
    expect(diag.some((line) => line.includes("[LX] 已被环境变量禁用"))).toBe(true);
    expect(diag.some((line) => line.includes("outer 链接验活通过"))).toBe(true);
    expect(response.headers.get("X-Lx-Diag-Included")).toBe("1");
  });

  it("LX 被禁用 + 网易兜底 outer 返回 HTML → 502 拒绝假活链，diag 记录验活失败", async () => {
    stubFetch([
      {
        match: /song\/detail/,
        respond: () => new Response(JSON.stringify({ songs: [{ id: 186016 }] }), { status: 200 }),
      },
      {
        match: /song\/media\/outer/,
        respond: () =>
          new Response("<!DOCTYPE html><html>404</html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          }),
      },
    ]);
    const response = await onRequest({
      request: makeRequest("types=url&source=netease&id=186016&br=320"),
      env: { LX_ENABLE: "false" },
    });
    expect(response.status).toBe(502);
    const data = await readJson(response);
    expect(data.error).toBe("upstream_unavailable");
    const diag = data.diag as string[];
    expect(
      diag.some((line) => line.includes("outer 链接未通过字节验活") && line.includes("拒绝返回"))
    ).toBe(true);
    // PROBE-PLAN：确定性非音频立即拒绝（diag 带 outcome 分类），不重试 outer 假链
    expect(diag.some((line) => line.includes("outcome=non_audio") && line.includes("prefix=<"))).toBe(true);
  });

  it("PROBE-PLAN：outer 假链（HTML）确定性拒绝 → 验活恰好 1 HEAD + 1 GET（不重试）", async () => {
    const outerMethods: string[] = [];
    stubFetch([
      {
        match: /song\/detail/,
        respond: () => new Response(JSON.stringify({ songs: [{ id: 186016 }] }), { status: 200 }),
      },
      {
        match: /song\/media\/outer/,
        respond: (input?: string | URL | Request, init?: RequestInit) => {
          const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
          outerMethods.push(method);
          return new Response("<html>404 NOT FOUND</html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        },
      },
    ]);
    const response = await onRequest({
      request: makeRequest("types=url&source=netease&id=186016&br=320"),
      env: { LX_ENABLE: "false" },
    });
    expect(response.status).toBe(502);
    // 单次验活 = 1 次 HEAD + 1 次 Range GET；HTML 确定性拒绝后不得出现第 2 次 GET
    expect(outerMethods.filter((m) => m === "GET")).toHaveLength(1);
    expect(outerMethods.filter((m) => m === "HEAD")).toHaveLength(1);
  });

  it("LX 启用但后端全失败 + 网易兜底失败 → 502 带 LX 加载成功与后端统计 diag", async () => {
    stubFetch([
      // 所有后端/上游请求一律网络失败：LX 请求、网易 detail 全挂
      { match: /.*/, respond: () => Promise.reject(new Error("connection refused")) },
    ]);
    const response = await onRequest({
      request: makeRequest("types=url&source=netease&id=186016&br=320"),
      env: {},
    });
    expect(response.status).toBe(502);
    const data = await readJson(response);
    expect(data.error).toBe("upstream_unavailable");
    const diag = data.diag as string[];
    expect(diag.some((line) => line.includes("[LX] 源加载成功"))).toBe(true);
    expect(diag.some((line) => line.includes("[LX] 源未取得可用链接"))).toBe(true);
    expect(diag.some((line) => line.includes("[LX] 后端请求统计"))).toBe(true);
  });

  it("search 类型不注入 diag（诊断只挂取链响应）", async () => {
    stubFetch([
      {
        match: /i-meto\.com/,
        respond: () =>
          new Response(
            JSON.stringify([
              {
                title: "晴天",
                author: "周杰伦",
                url: "https://api.i-meto.com/meting/api?server=netease&type=url&id=186016",
                pic: "https://api.i-meto.com/meting/api?server=netease&type=pic&id=186016",
                lrc: "https://api.i-meto.com/meting/api?server=netease&type=lrc&id=186016",
              },
            ]),
            { status: 200 }
          ),
      },
    ]);
    const response = await onRequest({
      request: makeRequest("types=search&source=netease&name=qingtian"),
      env: { LX_ENABLE: "false" },
    });
    expect(response.status).toBe(200);
    const data = await readJson(response);
    expect(Array.isArray(data)).toBe(true);
    expect(response.headers.get("X-Lx-Diag-Included")).toBeNull();
  });
});
