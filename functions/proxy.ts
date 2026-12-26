import {
  fetchLxUrl,
  isLxEnabled,
  verifyUrlLiveDetailed,
  DEFAULT_LX_SOURCE,
} from "./lib/lx-source-wrapper";
import { mapGdToLxMusicInfo, mapQualityToLx } from "./lib/song-id-mapper";
import { createDiagCollector, compactDiagLines, type DiagLog } from "./lib/diag";
import {
  kuwoRsSearch,
  neteaseLyric,
  neteasePic,
  neteasePlaylist,
  neteaseSearch,
  neteaseSearchViaMeting,
  neteaseSongUrl,
} from "./lib/search-fallback";

const API_BASE_URL = "https://music-api.gdstudio.xyz/api.php";

const AUDIO_HOST_RULES: Array<{ pattern: RegExp; referer: string }> = [
  { pattern: /(^|\.)kuwo\.cn$/i, referer: "https://www.kuwo.cn/" },
  { pattern: /(^|\.)bilivideo\.com$/i, referer: "https://www.bilibili.com/" },
  { pattern: /(^|\.)bilibili\.com$/i, referer: "https://www.bilibili.com/" },
  { pattern: /(^|\.)hdslb\.com$/i, referer: "https://www.bilibili.com/" },
  { pattern: /(^|\.)akamaized\.net$/i, referer: "https://www.bilibili.com/" },
  { pattern: /(^|\.)joox\.com$/i, referer: "https://www.joox.com/" },
];

const STABLE_SOURCES = new Set(["netease", "joox", "bilibili"]);

const SAFE_RESPONSE_HEADERS = [
  "content-type",
  "cache-control",
  "accept-ranges",
  "content-length",
  "content-range",
  "etag",
  "last-modified",
  "expires",
  "retry-after",
];

const CORS_BASE_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Max-Age": "86400",
};

function jsonError(status: number, error: string, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ error, ...extra }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
    },
  });
}

function handleOptions(): Response {
  return new Response(null, { status: 204, headers: { ...CORS_BASE_HEADERS } });
}

function pickCacheControl(types: string, source?: string): string {
  const normalized = (types || "").toLowerCase();
  const normalizedSource = (source || "").toLowerCase();

  if (normalized === "pic") {
    return "public, max-age=86400, s-maxage=604800";
  }
  if (normalized === "lyric") {
    return "public, max-age=3600, s-maxage=86400";
  }
  if (normalized === "url") {
    return "public, max-age=600, s-maxage=600";
  }
  if (normalized === "search" || normalized === "playlist") {
    if (normalizedSource && STABLE_SOURCES.has(normalizedSource)) {
      return "public, max-age=10, s-maxage=30";
    }
    return "public, max-age=10, s-maxage=10";
  }
  return "public, max-age=30, s-maxage=60";
}

function buildResponseHeaders(upstreamHeaders: Headers, types: string, source?: string): Headers {
  const headers = new Headers();

  for (const key of SAFE_RESPONSE_HEADERS) {
    const value = upstreamHeaders.get(key);
    if (value != null) {
      headers.set(key, value);
    }
  }

  if (!headers.has("cache-control")) {
    headers.set("cache-control", pickCacheControl(types, source));
  }
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json; charset=utf-8");
  }

  headers.set("Access-Control-Allow-Origin", "*");

  return headers;
}

function buildJsonResponse(data: unknown, types: string, source?: string, extraHeaders: Record<string, string> = {}): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": pickCacheControl(types, source),
    "Access-Control-Allow-Origin": "*",
    ...extraHeaders,
  });
  const body = JSON.stringify(data);
  headers.set("content-length", String(new TextEncoder().encode(body).length));
  return new Response(body, { status: 200, headers });
}

function buildUpstreamHeaders(request: Request, extra: Record<string, string> = {}): Headers {
  const headers = new Headers();
  const userAgent = request.headers.get("User-Agent");
  if (userAgent) {
    headers.set("User-Agent", userAgent);
  } else {
    headers.set("User-Agent", "Mozilla/5.0");
  }
  headers.set("Accept", "application/json");

  const rangeHeader = request.headers.get("Range");
  if (rangeHeader) {
    headers.set("Range", rangeHeader);
  }

  for (const [key, value] of Object.entries(extra)) {
    headers.set(key, value);
  }

  return headers;
}

function forwardSearchParams(source: URLSearchParams, target: URL, dropKeys: string[]): void {
  const drop = new Set(dropKeys);
  source.forEach((value, key) => {
    if (drop.has(key)) {
      return;
    }
    target.searchParams.set(key, value);
  });
}

function logDebug(...args: unknown[]): void {
  console.log(...args);
}

// ============ LX 源（落雪）播放链接接管（PLAN.md 3.2.1 / 2.4） ============
//
// FIX2-PLAN P0 诊断：diagLines 收集本次取链的 [LX] 全部诊断行（console 与响应 diag 双通道），
// 取链响应注入 X-Lx-Diag-Included: 1 + body.diag（前端只读 url 字段，不受影响），
// 用于在预览环境区分假说 A（Worker 出口被限流）/ B（源未启用/加载失败）/ C（映射或验活失败）。

async function proxyUrlViaLxSource(
  url: URL,
  env: unknown,
  diagLines: string[]
): Promise<Response | null> {
  const diag: DiagLog = createDiagCollector(diagLines, logDebug);
  const id = url.searchParams.get("id") || "";
  const gdSource = (url.searchParams.get("source") || "netease").trim();
  const br = url.searchParams.get("br") || "320";

  diag(`[LX] 取链开始 id=${id} source=${gdSource} br=${br}`);

  if (!id) {
    return null;
  }

  // GD 结果 → LX musicInfo（joox/bilibili/未知源返回 null，直接降级 GD）
  const musicInfo = mapGdToLxMusicInfo({ id, name: "", artist: "", source: gdSource });
  if (!musicInfo) {
    diag(`[LX] 跳过：平台 ${gdSource} 无对应 LX 源，降级 GD`);
    return null;
  }
  if (musicInfo.platform === "kw") {
    diag(`[LX] kuwo 映射: ${gdSource} id=${id} → platform=kw rid=${musicInfo.id}`);
  }
  const lxQuality = mapQualityToLx(br);

  diag(`[LX] 尝试获取播放链接 (platform=${musicInfo.platform}, quality=${lxQuality}, id=${id})`);

  const liveUrl = await fetchLxUrl({
    sourceKey: DEFAULT_LX_SOURCE,
    platform: musicInfo.platform,
    musicInfo,
    quality: lxQuality,
    env,
    fetchImpl: fetch.bind(globalThis),
    log: diag,
  });

  if (!liveUrl) {
    diag("[LX] 源未取得可用链接，降级 GD");
    return null;
  }

  diag(`[LX] 成功获取播放链接: ${liveUrl.slice(0, 140)}`);
  // LX 链接缓存 30 分钟（PLAN.md 3.2.1：比 GD 的 10 分钟更长）；
  // 成功响应同样带回 diag（后端统计/验活细分），供预览实测确认取链路径
  const diagPayload = compactDiagLines(diagLines);
  return buildJsonResponse(
    { url: liveUrl, diag: diagPayload },
    "url",
    gdSource,
    {
      "X-Source": "lx",
      "X-Lx-Diag-Included": "1",
      "Cache-Control": "public, max-age=1800, s-maxage=1800",
    }
  );
}

// ============ 搜索源替代（PLAN.md 2.3 方案 A + FIX-PLAN 2.5 P3 社区降级链） ============
// 实测（2026-12-26）：GD API 连接超时；网易 api/search/pc 返回 HTTP 200 + code:-462
// 风控墙（非 FIX-PLAN 所述 429），neteaseSearch 映射不出歌曲返回 null。
// 社区链：i-meto meting（实测存活）→ 酷我 r.s（实测存活）→ 网易 pc（风控恢复后生效）。
async function proxySearchViaNetease(
  url: URL
): Promise<Response | null> {
  const keyword = url.searchParams.get("name") || "";
  const count = Number(url.searchParams.get("count")) || 20;
  const page = Number(url.searchParams.get("pages")) || 1;
  const fetchImpl = fetch.bind(globalThis);

  const results = await neteaseSearch(keyword, count, page, fetchImpl);
  if (results && results.length > 0) {
    logDebug(`[搜索替代] 网易搜索 "${keyword}" 返回 ${results.length} 条`);
    return buildJsonResponse(results, "search", "netease");
  }
  logDebug("[搜索] 网易 API 不可用（风控墙/限流），降级社区 API");

  const metingResults = await neteaseSearchViaMeting(keyword, count, page, fetchImpl);
  if (metingResults) {
    logDebug(`[搜索] i-meto meting 成功，返回 ${metingResults.length} 条`);
    return buildJsonResponse(metingResults, "search", "netease");
  }
  logDebug("[搜索] i-meto meting 不可用，降级酷我检索");

  const kuwoResults = await kuwoRsSearch(keyword, count, page, fetchImpl);
  if (kuwoResults) {
    logDebug(`[搜索] 酷我 r.s 成功，返回 ${kuwoResults.length} 条`);
    return buildJsonResponse(kuwoResults, "search", "kuwo");
  }
  logDebug("[搜索] 全部搜索降级链均失败");
  return null;
}

async function proxyLyricViaNetease(url: URL): Promise<Response | null> {
  const id = url.searchParams.get("id") || "";
  const data = await neteaseLyric(id, fetch.bind(globalThis));
  if (!data) {
    return null;
  }
  return buildJsonResponse({ lyric: data.lyric }, "lyric", "netease");
}

async function proxyPicViaNetease(url: URL): Promise<Response | null> {
  const id = url.searchParams.get("id") || "";
  const data = await neteasePic(id, fetch.bind(globalThis));
  if (!data) {
    return null;
  }
  return buildJsonResponse(data, "pic", "netease");
}

/**
 * 酷我封面：pic_id 为 ALBUMID 时用 kuwo 官方专辑图接口（neteasePic 解析不了酷我 id）。
 * GD 正常时 pic_id 就是 ALBUMID；kuwoRsSearch 的映射保持一致。
 */
async function proxyPicViaKuwo(url: URL): Promise<Response | null> {
  const albumId = (url.searchParams.get("id") || "").trim();
  if (!/^\d+$/.test(albumId)) {
    return null;
  }
  const target = `https://img4.kuwo.cn/star/albumcover/${albumId}.jpg`;
  try {
    const response = await fetch(target, { method: "HEAD" });
    if (response.status === 200) {
      return buildJsonResponse({ url: target }, "pic", "kuwo");
    }
  } catch {
    // 图床不可达时走 GD/netease 链
  }
  return null;
}

async function proxyUrlViaNetease(
  url: URL,
  diagLines?: string[]
): Promise<Response | null> {
  const id = url.searchParams.get("id") || "";
  const diag = createDiagCollector(diagLines ?? [], logDebug);
  const data = await neteaseSongUrl(id, fetch.bind(globalThis));
  if (!data) {
    return null;
  }
  // FIX2-PLAN P1：outer 拼接链对付费/下架歌曲是 HTML 假活（Range 拉回 HTML），
  // 返回前必须过字节验活——终判落在音频魔数上，与 LX 链路同一标准
  const detail = await verifyUrlLiveDetailed(data.url, fetch.bind(globalThis));
  if (!detail.ok) {
    diag(
      `[网易兜底] outer 链接未通过字节验活 (headOk=${detail.headStatusOk}, probeOk=${detail.probeStatusOk}, kind=${detail.kind ?? "未识别"})，拒绝返回: ${data.url}`
    );
    return null;
  }
  diag(`[网易兜底] outer 链接验活通过 (kind=${detail.kind})`);
  return buildJsonResponse(data, "url", "netease");
}

async function proxyPlaylistViaNetease(url: URL): Promise<Response | null> {
  const playlistId = url.searchParams.get("id") || "";
  const data = await neteasePlaylist(playlistId, fetch.bind(globalThis));
  if (!data) {
    return null;
  }
  return buildJsonResponse(data, "playlist", "netease");
}

/** GD 上游不可用（网络失败/521/5xx）时按类型走替代链；搜索带社区 API 降级（P3） */
async function proxyApiViaNeteaseFallback(
  types: string,
  url: URL,
  diagLines?: string[]
): Promise<Response> {
  const fallbacks: Array<[string, (u: URL, d?: string[]) => Promise<Response | null>]> = [
    ["search", proxySearchViaNetease],
    ["lyric", proxyLyricViaNetease],
    ["pic", proxyPicViaNetease],
    ["pic", proxyPicViaKuwo],
    ["url", proxyUrlViaNetease],
    ["playlist", proxyPlaylistViaNetease],
  ];

  for (const [fallbackType, handler] of fallbacks) {
    if (types !== fallbackType) {
      continue;
    }
    const response = await handler(url, diagLines);
    if (response) {
      return response;
    }
  }

  return jsonError(502, "upstream_unavailable");
}

async function proxyApiRequest(url: URL, request: Request, env: unknown): Promise<Response> {
  const types = url.searchParams.get("types");
  if (!types) {
    return jsonError(400, "missing_types");
  }

  // === 取链诊断：types=url 时收集 [LX] 诊断行，LX 失败后随 GD/网易响应带回 ===
  const diagLines: string[] = [];
  if (types === "url") {
    if (isLxEnabled(env)) {
      try {
        const lxResponse = await proxyUrlViaLxSource(url, env, diagLines);
        if (lxResponse) {
          return lxResponse;
        }
      } catch (error) {
        diagLines.push(
          `[LX] 取链异常: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`
        );
        logDebug("[Proxy] LX 源异常，降级 GD:", error);
      }
    } else {
      diagLines.push("[LX] 已被环境变量禁用 (LX_ENABLE/LX_SOURCE)");
    }
  }
  // === LX 逻辑结束 ===

  const apiUrl = new URL(API_BASE_URL);
  forwardSearchParams(url.searchParams, apiUrl, ["target"]);

  const upstream = await fetch(apiUrl.toString(), {
    headers: buildUpstreamHeaders(request),
  }).catch(() => null);

  if (!upstream) {
    // GD 网络层不可达 → 搜索/歌词/封面/榜单/URL 走网易替代
    const response = await proxyApiViaNeteaseFallback(types, url, diagLines);
    return await withDiag(response, types, diagLines);
  }

  const source = apiUrl.searchParams.get("source") || "";
  const headers = buildResponseHeaders(upstream.headers, types, source);

  if (upstream.status === 429) {
    const retryAfter = upstream.headers.get("retry-after") || "";
    headers.set("Cache-Control", "no-store");
    const rateLimited = new Response(
      JSON.stringify({
        error: "rate_limited",
        retryAfter: retryAfter ? Number(retryAfter) || retryAfter : null,
      }),
      { status: 429, headers }
    );
    return await withDiag(rateLimited, types, diagLines);
  }

  if (upstream.status >= 500) {
    // GD 521/5xx → 同样走网易替代；替代也失败时保持原有 502 行为
    const fallbackResponse = await proxyApiViaNeteaseFallback(types, url, diagLines);
    if (fallbackResponse.status === 200) {
      return await withDiag(fallbackResponse, types, diagLines);
    }
    return await withDiag(
      new Response(JSON.stringify({ error: "upstream_unavailable" }), {
        status: 502,
        headers,
      }),
      types,
      diagLines
    );
  }

  return await withDiag(
    new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    }),
    types,
    diagLines
  );
}

/** types=url 响应注入诊断（FIX2-PLAN P0）：不改变原状态码与既有字段 */
async function withDiag(response: Response, types: string, diagLines: string[]): Promise<Response> {
  if (types !== "url" || diagLines.length === 0) {
    return response;
  }
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    return response;
  }
  return attachDiagToResponse(response, diagLines);
}

/**
 * 把 diag 行写回 JSON 响应体（body.diag）。
 * 无 content-length（流式 body）时先整体读出再重组——取链响应均为小 JSON，开销可忽略。
 */
async function attachDiagToResponse(response: Response, diagLines: string[]): Promise<Response> {
  let payload: Record<string, unknown> = {};
  try {
    payload = (await response.json()) as Record<string, unknown>;
  } catch {
    return response;
  }
  payload.diag = compactDiagLines(diagLines);
  const headers = new Headers(response.headers);
  headers.set("X-Lx-Diag-Included", "1");
  headers.set("content-length", String(new TextEncoder().encode(JSON.stringify(payload)).length));
  headers.delete("content-encoding");
  return new Response(JSON.stringify(payload), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function matchAudioRule(hostname: string): { pattern: RegExp; referer: string } | null {
  if (!hostname) return null;
  for (const rule of AUDIO_HOST_RULES) {
    if (rule.pattern.test(hostname)) {
      return rule;
    }
  }
  return null;
}

function isAllowedAudioHost(hostname: string): boolean {
  return matchAudioRule(hostname) !== null;
}

function normalizeAudioUrl(rawUrl: string): { url: URL; referer: string } | null {
  try {
    const parsed = new URL(rawUrl);
    const rule = matchAudioRule(parsed.hostname);
    if (!rule) {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    parsed.protocol = "http:";
    return { url: parsed, referer: rule.referer };
  } catch {
    return null;
  }
}

async function proxyAudioRequest(targetUrl: string, request: Request): Promise<Response> {
  const normalized = normalizeAudioUrl(targetUrl);
  if (!normalized) {
    return jsonError(400, "invalid_target");
  }

  const upstream = await fetch(normalized.url.toString(), {
    method: request.method,
    headers: buildUpstreamHeaders(request, {
      Referer: normalized.referer,
    }),
  }).catch(() => null);

  if (!upstream) {
    return jsonError(502, "upstream_unavailable");
  }

  const headers = new Headers();
  for (const key of SAFE_RESPONSE_HEADERS) {
    const value = upstream.headers.get(key);
    if (value != null) {
      headers.set(key, value);
    }
  }

  if (!headers.has("cache-control")) {
    headers.set("cache-control", "public, max-age=3600, s-maxage=86400");
  }
  if (!headers.has("content-type")) {
    const ct = upstream.headers.get("content-type");
    if (ct) headers.set("content-type", ct);
  }

  headers.set("Access-Control-Allow-Origin", "*");

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

export async function onRequest(context: { request: Request; env?: unknown }): Promise<Response> {
  const { request, env } = context;

  if (request.method === "OPTIONS") {
    return handleOptions();
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonError(405, "method_not_allowed");
  }

  const url = new URL(request.url);
  const target = url.searchParams.get("target");

  try {
    if (target) {
      return await proxyAudioRequest(target, request);
    }
    return await proxyApiRequest(url, request, env);
  } catch {
    return jsonError(500, "internal_error");
  }
}
