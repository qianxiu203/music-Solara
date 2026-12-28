/**
 * LX 源加载、鉴活与降级编排（PLAN.md 2.4 / 3.1.2；FIX2-PLAN P1 模块化执行）
 *
 * - 源脚本以固定版本随仓库发布（functions/lib/lx-source-*.js），经 lx-source-embed.ts
 *   嵌入为字符串常量（scripts/embed-lx-source.mjs 生成，构建期一致性测试把关），
 *   严禁运行时动态拉取。
 * - 模块化执行（FIX2-PLAN P1）：workerd 禁止 new Function/eval（预览实测 EvalError，
 *   假说 B 根因），源脚本经 lx-source-module.ts 静态打包、模块顶层执行：
 *   单例垫片先注入 globalThis.lx，源脚本顶层注册 handler 并 send inited。
 *   每次调用在单例垫片上按请求配置钳制/日志（configure），多预算并发由垫片兜底。
 * - 竞速与超时：源脚本内部按平台固定顺序串行尝试后端（官方脚本除 2026-12-28 按
 *   NOGD 方案移除 gd/GDStudio 后端与 fishApi（经 GD 音乐台域名取链）后端外不做改动），
 *   垫片将单请求超时钳制到 BACKEND_TIMEOUT_MS，并对整次调用施加 TOTAL_TIMEOUT_MS
 *   总预算（超时 fail-fast 剩余后端），Promise.race 兜底外层超时。
 * - Worker 侧验活：返回 URL 经 Level1 HEAD → Level2 Range(4KB) + 音频魔数校验后才返回给前端。
 */

import { type LxShim } from "./lx-shim";
import { lxSourceShim } from "./lx-source-module";
import { LX_SOURCE_FILES } from "./lx-source-embed";

/** 模块化源脚本只加载一次（单例垫片）；失败不缓存拒绝，后续调用可重试并再次输出诊断 */
let singletonLoad: Promise<LxShim> | null = null;

function loadLxSourceModule(log: (message: string, ...rest: unknown[]) => void): Promise<LxShim> {
  if (!singletonLoad) {
    singletonLoad = (async () => {
      const startedAt = Date.now();
      try {
        // lx-source-module 的 import 顺序保证：单例垫片先注入 globalThis.lx，
        // 源脚本顶层随后执行（注册 handler + inited + 预热请求）
        const mod = await import("./lx-source-module");
        log(`[LX] 模块化源脚本顶层执行完成 (${Date.now() - startedAt}ms)`);
        return mod.lxSourceShim;
      } catch (error) {
        log("[LX] 源脚本模块执行异常:", error);
        singletonLoad = null;
        throw error instanceof Error ? error : new Error(String(error));
      }
    })();
  }
  return singletonLoad;
}

export interface LxSourceEntry {
  version: string;
  file: string;
  supportedPlatforms: string[];
  supportedQualities: string[];
}

/** 固定版本源清单：升级时新增带版本号的文件并在此登记，不覆盖旧文件 */
export const LX_SOURCES: Record<string, LxSourceEntry> = {
  jiaru1_yinyueyuan: {
    version: "v1.0.5-20261214",
    file: "lx-source-jiaru1-yinyueyuan-v1.0.5-20261214.js",
    supportedPlatforms: ["wy", "kw", "kg", "tx", "mg", "qs"],
    supportedQualities: ["128k", "320k", "flac", "flac24bit"],
  },
};

export const DEFAULT_LX_SOURCE = "jiaru1_yinyueyuan";
export type SourceKey = keyof typeof LX_SOURCES;

/** 配置（PLAN.md 2.4.1/2.4.2，可用环境变量覆盖）
 * FIX-PLAN P0 曾把总预算收紧到 3s；FIX2-PLAN 预览实测：wy 链头 5-6 个后端全死后端
 * （403/429/timeout）就会耗尽 3s，链中后段的可用后端（长青/直链组）永远轮不到。
 * 单请求仍钳制 1200ms（后端普遍 1s 内给出判定），总预算放宽到 6500ms ≈ 可扫
 * 5-8 个后端；仍可用 LX_BACKEND_TIMEOUT_MS / LX_TOTAL_TIMEOUT_MS 环境变量调整。 */
export const BACKEND_TIMEOUT_MS = 1200;
export const TOTAL_TIMEOUT_MS = 6500;
export const VERIFY_TIMEOUT_MS = 1500;

export interface LxLoadResult {
  shim: LxShim;
  sourceKey: string;
  version: string;
  initedPlatforms: string[];
}

export function getSourceInfo(sourceKey: string): LxSourceEntry | null {
  return LX_SOURCES[sourceKey] || null;
}

/** 环境变量开关：LX_ENABLE=false/0/off/no 或 LX_SOURCE=disabled 时快速禁用（PLAN 7.2.3） */
export function isLxEnabled(env: unknown): boolean {
  const envObj = (env || {}) as Record<string, unknown>;
  const flag = String(envObj.LX_ENABLE ?? "").trim().toLowerCase();
  if (["false", "0", "off", "no"].includes(flag)) {
    return false;
  }
  if (String(envObj.LX_SOURCE ?? "").trim().toLowerCase() === "disabled") {
    return false;
  }
  return true;
}

function readNumberEnv(env: unknown, key: string, fallback: number): number {
  const envObj = (env || {}) as Record<string, unknown>;
  const value = Number(envObj[key]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 从构建期嵌入常量读取脚本（也可经 KV 覆盖，便于运维热换版本） */
export async function readSourceScript(fileName: string, env: unknown): Promise<string> {
  const envObj = (env || {}) as Record<string, unknown>;
  const kvBinding = envObj.LX_SOURCES_KV as { get?: (key: string) => Promise<string | null> } | undefined;
  if (kvBinding && typeof kvBinding.get === "function") {
    try {
      const kvValue = await kvBinding.get(`lx-source:${fileName}`);
      if (kvValue) {
        return kvValue;
      }
    } catch {
      // KV 读取失败回退到嵌入版本
    }
  }
  const embedded = LX_SOURCE_FILES[fileName];
  if (typeof embedded !== "string" || embedded.length === 0) {
    throw new Error(`嵌入常量中缺少源脚本: ${fileName}`);
  }
  return embedded;
}

/**
 * 加载 LX 源（FIX2-PLAN P1 模块化执行版）。
 *
 * workerd 禁止 new Function/eval（预览实测 EvalError），源脚本改为构建期静态打包 +
 * 模块顶层执行：lx-source-module.ts 先加载单例垫片（注入 globalThis.lx），再执行源
 * 脚本（注册 handler、send inited、发出 lerd/星海预热请求）。本函数不再执行脚本，
 * 只在单例垫片上按当前请求配置（预算钳制、fetch、日志），返回统一加载结果。
 * 同一 isolate 重复调用零重复加载；多预算并发由垫片 budgetDeadlineMs 语义兜底。
 */
export async function loadLxSource(
  sourceKey: string,
  env: unknown,
  fetchImpl: typeof fetch,
  log: (message: string, ...rest: unknown[]) => void = () => {}
): Promise<LxLoadResult | null> {
  const entry = getSourceInfo(sourceKey);
  if (!entry) {
    log(`[LX] 未知源: ${sourceKey}`);
    return null;
  }

  // 打包版源脚本一致性在构建期测试保证（嵌入常量与仓库文件逐字节一致）；
  // 运行时执行固定走构建期模块，KV 热覆盖不再参与执行（见 REPORT3 已知缺口）
  let singleton: LxShim;
  try {
    singleton = await loadLxSourceModule(log);
  } catch {
    return null;
  }

  if (!singleton.requestHandler) {
    log("[LX] 源脚本未注册 request handler");
    return null;
  }
  if (!singleton.initedPayload || singleton.initedPayload.status !== true) {
    log("[LX] 源脚本未发出成功的 inited 信号");
    return null;
  }

  const backendTimeoutMs = readNumberEnv(env, "LX_BACKEND_TIMEOUT_MS", BACKEND_TIMEOUT_MS);
  singleton.configure({
    fetchImpl,
    maxRequestTimeoutMs: backendTimeoutMs,
    log,
  });

  const platforms = Object.keys(singleton.initedPayload.sources || {});
  log(
    `[LX] 源加载成功: ${sourceKey} ${entry.version}，平台: ${platforms.join(",")}, 单请求钳制 ${backendTimeoutMs}ms`
  );
  return { shim: singleton, sourceKey, version: entry.version, initedPlatforms: platforms };
}

export interface LivenessConfig {
  quickHead: (url: string, timeoutMs: number) => Promise<boolean>;
  rangeCheck: (url: string, timeoutMs: number) => Promise<boolean>;
  /** Level 3：读响应前几 KB 做音频魔数校验；缺省时验活只查 HTTP 状态（保持旧测试桩兼容） */
  byteCheck?: (url: string, timeoutMs: number) => Promise<boolean>;
  /** Level 3 细分：返回识别出的音频格式（诊断用，与 byteCheck 共享探测缓存）；缺省时细分只有布尔 */
  probeKind?: (url: string, timeoutMs: number) => Promise<AudioKind | null>;
}

export type AudioKind = "mp3" | "m4a" | "flac" | "ogg" | "wav";

/** 音频魔数识别（FIX-PLAN P1）：命中返回格式，未识别返回 null（含 HTML 错误页） */
export function detectAudioKind(buffer: ArrayBuffer): AudioKind | null {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 4) {
    return null;
  }
  if (bytes[0] === 0x3c) {
    // '<' 开头：HTML 错误页（<!DOCTYPE / <html> 等）
    return null;
  }
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    return "mp3"; // "ID3" 标签头
  }
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x18) !== 0x08) {
    return "mp3"; // MPEG frame sync（0xFFFx/0xFFEx；0xFF 0xF8/0x78 为无效版本）
  }
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return "m4a"; // ISO-BMFF "ftyp"（偏移 4）
  }
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
    return "flac"; // "fLaC"
  }
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return "ogg"; // "OggS"
  }
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    return "wav"; // "RIFF"
  }
  return null;
}

/** 读取响应体前 maxBytes 字节后立即 cancel，避免 CDN 忽略 Range 时下载整首歌 */
async function readBodyPrefix(response: Response, maxBytes: number): Promise<ArrayBuffer> {
  const declared = Number(response.headers.get("content-length") || 0);
  const body = response.body;
  if (!body || (declared > 0 && declared <= maxBytes)) {
    return response.arrayBuffer();
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (received < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) {
        break;
      }
      chunks.push(value);
      received += value.length;
    }
  } finally {
    try {
      reader.cancel();
    } catch {
      // 流已结束/关闭，忽略
    }
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged.buffer;
}

const LIVENESS_PROBE_BYTES = 4096;

/** Level1 HEAD / Level2 Range / Level3 音频魔数验活（Worker fetch 实现） */
export function defaultLivenessConfig(fetchImpl: typeof fetch): LivenessConfig {
  const requestLike = async (url: string, method: string, timeoutMs: number): Promise<boolean> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method,
        headers: method === "GET" ? { Range: `bytes=0-${LIVENESS_PROBE_BYTES - 1}` } : undefined,
        signal: controller.signal,
        redirect: "follow",
      });
      return response.status >= 200 && response.status < 400;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  // L2 与 L3 都是带 Range 的 GET：共用同一探测（状态 + 魔数缓存单槽），避免同一 URL 连打两次
  let probedUrl: string | null = null;
  let probedStatusOk = false;
  let probedKind: AudioKind | null = null;

  const probe = async (url: string, timeoutMs: number): Promise<{ statusOk: boolean; kind: AudioKind | null }> => {
    if (url === probedUrl) {
      return { statusOk: probedStatusOk, kind: probedKind };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        headers: { Range: `bytes=0-${LIVENESS_PROBE_BYTES - 1}` },
        signal: controller.signal,
        redirect: "follow",
      });
      const statusOk = response.status >= 200 && response.status < 400;
      const kind = statusOk ? detectAudioKind(await readBodyPrefix(response, LIVENESS_PROBE_BYTES)) : null;
      probedUrl = url;
      probedStatusOk = statusOk;
      probedKind = kind;
      return { statusOk, kind };
    } catch {
      // 网络/超时失败不入缓存（URL 可能瞬断，后续重试应真实发请求）
      return { statusOk: false, kind: null };
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    quickHead: (url, timeoutMs) => requestLike(url, "HEAD", timeoutMs),
    rangeCheck: async (url, timeoutMs) => (await probe(url, timeoutMs)).statusOk,
    byteCheck: async (url, timeoutMs) => {
      const result = await probe(url, timeoutMs);
      return result.statusOk && result.kind !== null;
    },
    probeKind: async (url, timeoutMs) => {
      const result = await probe(url, timeoutMs);
      return result.statusOk ? result.kind : null;
    },
  };
}

/** 验活细分结果（FIX2-PLAN T1.4 诊断）：区分"状态不可用"与"状态可用但非音频"两类失败 */
export interface LivenessDetail {
  ok: boolean;
  /** L1 HEAD 状态是否可用（null = 未执行） */
  headStatusOk: boolean | null;
  /** L2 Range GET 状态是否可用（null = 未执行） */
  probeStatusOk: boolean | null;
  /** L3 魔数识别结果（null = 未执行或未识别，含 HTML/JSON/空体） */
  kind: AudioKind | null;
}

/** 三级验活编排：HEAD → Range → 音频魔数（FIX2-PLAN 2.3 / PLAN.md 2.4.2） */
export async function verifyUrlLive(
  url: string,
  fetchImpl: typeof fetch,
  config: LivenessConfig = defaultLivenessConfig(fetchImpl),
  timeoutMs = VERIFY_TIMEOUT_MS
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  // 实测教训（REPORT2 P1）：网易 outer 等假链接对 HEAD 返回 200、GET 返回 HTML，
  // 仅凭状态码的 L1/L2 都会放行。因此终判必须落在字节魔数上：
  // - 无 byteCheck 的自定义 config（旧测试桩/调用方）保持纯状态语义（L1→L2）；
  // - 默认 config 的 L2 GET 自带魔数校验（probe），HEAD 只用来提前短路纯 5xx。
  if (!config.byteCheck) {
    if (await config.quickHead(url, timeoutMs)) {
      return true;
    }
    return config.rangeCheck(url, timeoutMs);
  }

  // HEAD 成功仍要过字节校验（HEAD 200 的 HTML 假链接）；HEAD 失败时 L2 GET 兜底
  if (!(await config.quickHead(url, timeoutMs))) {
    if (!(await config.rangeCheck(url, timeoutMs))) {
      return false;
    }
  }
  return config.byteCheck(url, timeoutMs);
}

/**
 * 带细分结果的验活（FIX2-PLAN T1.4）：仅当 config.byteCheck 存在时给出 L1/L2/L3 明细，
 * 用于区分"状态不可用"（后端不可达/限流）与"状态可用但非音频"（outer 假活链被正确拦截）。
 * 编排与 verifyUrlLive 一致：HEAD 失败才走 L2 GET 兜底；终判必须落在字节魔数上。
 */
export async function verifyUrlLiveDetailed(
  url: string,
  fetchImpl: typeof fetch,
  config: LivenessConfig = defaultLivenessConfig(fetchImpl),
  timeoutMs = VERIFY_TIMEOUT_MS
): Promise<LivenessDetail> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, headStatusOk: null, probeStatusOk: null, kind: null };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, headStatusOk: null, probeStatusOk: null, kind: null };
  }
  if (!config.byteCheck) {
    const ok = await verifyUrlLive(url, fetchImpl, config, timeoutMs);
    return { ok, headStatusOk: null, probeStatusOk: null, kind: null };
  }

  const headStatusOk = await config.quickHead(url, timeoutMs);
  const probeStatusOk = await config.rangeCheck(url, timeoutMs);
  if (!probeStatusOk) {
    return { ok: false, headStatusOk, probeStatusOk, kind: null };
  }
  const byteOk = await config.byteCheck(url, timeoutMs);
  const kindLabel = config.probeKind ? await config.probeKind(url, timeoutMs) : null;
  return { ok: byteOk, headStatusOk, probeStatusOk, kind: byteOk ? kindLabel : null };
}

export interface FetchLxUrlParams {
  sourceKey?: string;
  platform: string;
  musicInfo: Record<string, unknown>;
  quality: string;
  env: unknown;
  fetchImpl: typeof fetch;
  log?: (message: string, ...rest: unknown[]) => void;
  verify?: LivenessConfig;
}

/**
 * LX 播放链接获取主入口：
 * 加载源 →（预算内）调用 handler → Promise.race 总超时兜底 → 验活。
 * 任一环节失败返回 null，由 proxy.ts 走网易 outer 兜底（NOGD：不再降级 GD）。
 */
export async function fetchLxUrl(params: FetchLxUrlParams): Promise<string | null> {
  const log = params.log || (() => {});
  const sourceKey = params.sourceKey || DEFAULT_LX_SOURCE;

  const startedAt = Date.now();
  const loadStartedAt = startedAt;
  const loadResult = await loadLxSource(sourceKey, params.env, params.fetchImpl, log);
  if (!loadResult) {
    log(`[LX] 源加载失败 (source=${sourceKey}, 耗时 ${Date.now() - loadStartedAt}ms)`);
    return null;
  }
  log(
    `[LX] 源加载成功 (source=${sourceKey}, 耗时 ${Date.now() - loadStartedAt}ms, 平台: ${loadResult.initedPlatforms.join(",")})`
  );

  const budgetMs = readNumberEnv(params.env, "LX_TOTAL_TIMEOUT_MS", TOTAL_TIMEOUT_MS);

  const shim = loadResult.shim;
  shim.resetRequestStats();
  const handlerCall = shim
    .handleMusicUrlRequest(params.platform, params.musicInfo, params.quality, { budgetMs })
    .then((result) => (result && typeof result.url === "string" && result.url ? result.url : null))
    .catch((error: unknown) => {
      log(
        `[LX] 源返回失败 (platform=${params.platform}, quality=${params.quality}): ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return null;
    });

  // 总预算 + 1.5s 余量：即使源脚本内部卡死也不会拖垮 Worker
  const deadlineGuard = new Promise<null>((resolve) => setTimeout(() => resolve(null), budgetMs + 1500));
  const url = await Promise.race([handlerCall, deadlineGuard]);
  log(
    `[LX] 后端请求统计 (platform=${params.platform}): 共 ${shim.requestCount} 次, 失败 ${shim.failedRequestCount} 次, 并发峰值 ${shim.maxInFlightRequests}, 结果样本 [${shim.recentRequestOutcomes.join(",")}]`
  );
  if (!url) {
    log(`[LX] 未在预算 ${budgetMs}ms 内取得链接 (platform=${params.platform})`);
    return null;
  }

  const liveness = params.verify || defaultLivenessConfig(params.fetchImpl);
  const detail = await verifyUrlLiveDetailed(url, params.fetchImpl, liveness);
  if (!detail.ok) {
    log(
      `[LX] 验活失败: headOk=${fmtBool(detail.headStatusOk)}, probeOk=${fmtBool(detail.probeStatusOk)}, kind=${detail.kind ?? "未识别"}（音频魔数校验拒绝），降级: ${url.slice(0, 140)}`
    );
    return null;
  }

  log(
    `[LX] 验活通过: kind=${detail.kind ?? "未知"}, headOk=${fmtBool(detail.headStatusOk)}, probeOk=${fmtBool(detail.probeStatusOk)}, 总耗时 ${Date.now() - startedAt}ms: ${url.slice(0, 140)}`
  );
  return url;
}

function fmtBool(value: boolean | null): string {
  return value === null ? "-" : value ? "true" : "false";
}
