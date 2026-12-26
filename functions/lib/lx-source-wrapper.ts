/**
 * LX 源加载、鉴活与降级编排（PLAN.md 2.4 / 3.1.2）
 *
 * - 源脚本以固定版本随仓库发布（functions/lib/lx-source-*.js），经 lx-source-embed.ts
 *   在构建期嵌入为字符串常量（scripts/embed-lx-source.mjs 生成），严禁运行时动态拉取。
 * - 沙箱执行：new Function('globalThis', ...)，源脚本只能看到 lx 垫片与最小全局，
 *   且只具备 lx.request 网络能力（无 KV/D1/env/secret 访问面）。
 * - 竞速与超时：源脚本内部按平台固定顺序串行尝试后端（官方脚本不可改动），
 *   垫片将单请求超时钳制到 BACKEND_TIMEOUT_MS，并对整次调用施加 TOTAL_TIMEOUT_MS
 *   总预算（超时 fail-fast 剩余后端），Promise.race 兜底外层超时。
 * - Worker 侧验活：返回 URL 经 Level1 HEAD → Level2 Range(1KB) 校验后才返回给前端。
 */

import { createLxShim, type LxShim } from "./lx-shim";
import { LX_SOURCE_FILES } from "./lx-source-embed";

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

/** 配置（PLAN.md 2.4.1/2.4.2，可用环境变量覆盖） */
export const BACKEND_TIMEOUT_MS = 2000;
export const TOTAL_TIMEOUT_MS = 5000;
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
 * 加载并执行源脚本。每次调用独立加载（加载即注册 handler 并 send inited），
 * 可播 URL 的性能缓存由 proxy.ts 的边缘缓存承担。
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

  let sourceCode: string;
  try {
    sourceCode = await readSourceScript(entry.file, env);
  } catch (error) {
    log(`[LX] 无法读取源脚本 ${entry.file}:`, error);
    return null;
  }

  const shim = createLxShim(fetchImpl, {
    maxRequestTimeoutMs: readNumberEnv(env, "LX_BACKEND_TIMEOUT_MS", BACKEND_TIMEOUT_MS),
    log,
  });

  try {
    const sandboxGlobal = { lx: shim.api };
    const moduleObj = { exports: {} as Record<string, unknown> };
    const executor = new Function("globalThis", "exports", "module", sourceCode);
    executor(sandboxGlobal, moduleObj.exports, moduleObj);
  } catch (error) {
    log("[LX] 源脚本执行异常:", error);
    return null;
  }

  if (!shim.requestHandler) {
    log("[LX] 源脚本未注册 request handler");
    return null;
  }
  if (!shim.initedPayload || shim.initedPayload.status !== true) {
    log("[LX] 源脚本未发出成功的 inited 信号");
    return null;
  }

  const platforms = Object.keys(shim.initedPayload.sources || {});
  log(`[LX] 源加载成功: ${sourceKey} ${entry.version}，平台: ${platforms.join(",")}`);
  return { shim, sourceKey, version: entry.version, initedPlatforms: platforms };
}

export interface LivenessConfig {
  quickHead: (url: string, timeoutMs: number) => Promise<boolean>;
  rangeCheck: (url: string, timeoutMs: number) => Promise<boolean>;
}

/** Level1 HEAD / Level2 Range 验活（Worker fetch 实现） */
export function defaultLivenessConfig(fetchImpl: typeof fetch): LivenessConfig {
  const requestLike = async (url: string, method: string, timeoutMs: number): Promise<boolean> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method,
        headers: method === "GET" ? { Range: "bytes=0-1024" } : undefined,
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

  return {
    quickHead: (url, timeoutMs) => requestLike(url, "HEAD", timeoutMs),
    rangeCheck: (url, timeoutMs) => requestLike(url, "GET", timeoutMs),
  };
}

/** 三级验活编排：HEAD → Range → false（PLAN.md 2.4.2） */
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

  if (await config.quickHead(url, timeoutMs)) {
    return true;
  }
  return config.rangeCheck(url, timeoutMs);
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
 * 任一环节失败返回 null，由 proxy.ts 降级 GD。
 */
export async function fetchLxUrl(params: FetchLxUrlParams): Promise<string | null> {
  const log = params.log || (() => {});
  const sourceKey = params.sourceKey || DEFAULT_LX_SOURCE;

  const loadResult = await loadLxSource(sourceKey, params.env, params.fetchImpl, log);
  if (!loadResult) {
    return null;
  }

  const budgetMs = readNumberEnv(params.env, "LX_TOTAL_TIMEOUT_MS", TOTAL_TIMEOUT_MS);

  const handlerCall = loadResult.shim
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
  if (!url) {
    log(`[LX] 未在预算 ${budgetMs}ms 内取得链接 (platform=${params.platform})`);
    return null;
  }

  const live = await verifyUrlLive(url, params.fetchImpl, params.verify);
  if (!live) {
    log(`[LX] 验活失败，降级: ${url.slice(0, 140)}`);
    return null;
  }

  log(`[LX] 验活通过: ${url.slice(0, 140)}`);
  return url;
}
