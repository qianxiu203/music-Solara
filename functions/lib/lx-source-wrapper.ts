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
import { PDONE_SOURCE_KEY } from "./lx-source-keys";
import { lxSourceShim } from "./lx-source-module";
import { LX_SOURCE_FILES } from "./lx-source-embed";

/** 每源独立的模块加载缓存：同一 isolate 各源脚本只顶层执行一次（ESM 缓存保证幂等），
 * 失败不缓存拒绝，后续调用可重试并再次输出诊断（回滚切换到另一源时按需加载对应入口） */
const sourceModuleLoads = new Map<string, Promise<LxShim>>();

function loadLxSourceModule(
  sourceKey: string,
  log: (message: string, ...rest: unknown[]) => void
): Promise<LxShim> {
  const cached = sourceModuleLoads.get(sourceKey);
  if (cached) {
    return cached;
  }
  const load = (async () => {
    const startedAt = Date.now();
    try {
      // 双源各自入口：module-pdone（pdone_allinone）与 module（jiaru1_yinyueyuan）
      // 共享同一单例垫片实例（先到者创建，后到者经 api.__lxShimInstance 标记复用）；
      // import 顺序保证：单例垫片先注入 globalThis.lx，源脚本顶层随后执行
      // （注册 handler + inited + 预热请求）。
      if (sourceKey === PDONE_SOURCE_KEY) {
        const mod = await import("./lx-source-module-pdone");
        return mod.pdoneSourceShim;
      }
      const mod = await import("./lx-source-module");
      return mod.lxSourceShim;
    } catch (error) {
      log("[LX] 源脚本模块执行异常:", error);
      sourceModuleLoads.delete(sourceKey);
      throw error instanceof Error ? error : new Error(String(error));
    }
  })();
  sourceModuleLoads.set(sourceKey, load);
  return load;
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
  pdone_allinone: {
    version: "v1.0.0-20261228",
    file: "lx-source-pdone-allinone-v1.0.0-20261228.js",
    supportedPlatforms: ["wy", "tx", "kw", "kg", "mg"],
    supportedQualities: ["128k", "320k", "flac"],
  },
};

export const DEFAULT_LX_SOURCE = "pdone_allinone";
export type SourceKey = keyof typeof LX_SOURCES;

/**
 * 环境变量 LX_SOURCE → 规范 sourceKey（ALLINONE 方案 5.4 回滚开关）。
 * 未设置 → DEFAULT_LX_SOURCE；已知 key 大小写不敏感；未知 key → null。
 * 未知 key 返回 null（上层安全禁用）而非静默回退默认源：回滚开关拼错时宁可不取链，
 * 避免以为已回滚实际仍在用新源。
 */
export function resolveSourceKey(env: unknown): string | null {
  const envObj = (env || {}) as Record<string, unknown>;
  const raw = String(envObj.LX_SOURCE ?? "").trim().toLowerCase();
  if (!raw) {
    return DEFAULT_LX_SOURCE;
  }
  return raw in LX_SOURCES ? raw : null;
}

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

/** 环境变量开关：LX_ENABLE=false/0/off/no、LX_SOURCE=disabled 或未知 LX_SOURCE 时禁用（PLAN 7.2.3） */
export function isLxEnabled(env: unknown): boolean {
  const envObj = (env || {}) as Record<string, unknown>;
  const flag = String(envObj.LX_ENABLE ?? "").trim().toLowerCase();
  if (["false", "0", "off", "no"].includes(flag)) {
    return false;
  }
  if (String(envObj.LX_SOURCE ?? "").trim().toLowerCase() === "disabled") {
    return false;
  }
  // 未知 LX_SOURCE 安全禁用：拼错的回滚开关不静默回退默认源
  return resolveSourceKey(env) !== null;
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
    singleton = await loadLxSourceModule(sourceKey, log);
  } catch {
    return null;
  }

  // 多源（ALLINONE 方案 5.3）：按 sourceKey 从共享垫片的登记表取本源的 handler/inited，
  // 两个源脚本共存于同一实例，裸读 requestHandler/initedPayload 会取到对方源的登记
  const registration = singleton.getSourceRegistration(sourceKey);
  if (!registration) {
    log("[LX] 源脚本未注册 request handler");
    return null;
  }
  if (!registration.initedPayload || registration.initedPayload.status !== true) {
    log("[LX] 源脚本未发出成功的 inited 信号");
    return null;
  }

  const backendTimeoutMs = readNumberEnv(env, "LX_BACKEND_TIMEOUT_MS", BACKEND_TIMEOUT_MS);
  singleton.configure({
    fetchImpl,
    maxRequestTimeoutMs: backendTimeoutMs,
    log,
  });

  const platforms = Object.keys(registration.initedPayload.sources || {});
  log(
    `[LX] 源加载成功: ${sourceKey} ${entry.version}，平台: ${platforms.join(",")}, 单请求钳制 ${backendTimeoutMs}ms`
  );
  return { shim: singleton, sourceKey, version: entry.version, initedPlatforms: platforms };
}

export type AudioKind = "mp3" | "m4a" | "flac" | "ogg" | "wav";

/** 单次探测结果分类（PROBE-PLAN）：accepted = 200/206 + 足够识别头 + 音频魔数命中 */
export type ProbeOutcome = "accepted" | "timeout" | "network" | "http" | "non_audio";

/** 探测阶段：HEAD 仅作诊断/短路信息，Range GET 同时提供状态与字节证据 */
export type ProbePhase = "HEAD" | "RANGE";

/** 单次探测结构化结果（PROBE-PLAN）：状态、关键响应头、字节证据与失败分类合并为一条 */
export interface ProbeAttempt {
  /** Range 尝试序号（1 起）；HEAD 摘要记为 0 */
  attempt: number;
  phase: ProbePhase;
  elapsedMs: number;
  /** redirect follow 后的最终 HTTP 状态；null = 请求未发出或异常/超时 */
  status: number | null;
  contentType: string | null;
  contentRange: string | null;
  contentLength: number | null;
  bytesRead: number;
  kind: AudioKind | null;
  redirected: boolean;
  /** redirect follow 后的最终 host（截断，避免完整 URL 泄漏） */
  finalHost: string | null;
  /** 非音频体前缀分类："<" / "{" / "unknown" / "empty"（只记分类，不输出原始字节） */
  bodyPrefix: string | null;
  outcome: ProbeOutcome;
  /** 瞬态失败（timeout/network/429/5xx/空体短体/可疑 200 非音频）→ 允许一次受预算复测；确定性失败立即拒绝 */
  transient: boolean;
  /** 0 = 首试，1 = 复测 */
  retryIndex: number;
}

export interface LivenessConfig {
  quickHead: (url: string, timeoutMs: number) => Promise<boolean>;
  rangeCheck: (url: string, timeoutMs: number) => Promise<boolean>;
  /** Level 3：读响应前几 KB 做音频魔数校验；缺省时验活只查 HTTP 状态（保持旧测试桩兼容） */
  byteCheck?: (url: string, timeoutMs: number) => Promise<boolean>;
  /** Level 3 细分：返回识别出的音频格式（诊断用，与 byteCheck 共享探测缓存）；缺省时细分只有布尔 */
  probeKind?: (url: string, timeoutMs: number) => Promise<AudioKind | null>;
  /** 结构化单次探测（PROBE-PLAN）：一次 Range GET 同时返回状态/头/字节证据与失败分类。
   *  存在时 verifyUrlLive/verifyUrlLiveDetailed 走结构化编排（瞬态失败复测 1 次），不走布尔三段路径 */
  probe?: (url: string, timeoutMs: number) => Promise<ProbeAttempt>;
}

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
async function readBodyPrefix(
  response: Response,
  maxBytes: number
): Promise<{ buffer: ArrayBuffer; bytesRead: number }> {
  const declared = Number(response.headers.get("content-length") || 0);
  const body = response.body;
  if (!body || (declared > 0 && declared <= maxBytes)) {
    const buffer = await response.arrayBuffer();
    return { buffer, bytesRead: buffer.byteLength };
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
  return { buffer: merged.buffer, bytesRead: received };
}

const LIVENESS_PROBE_BYTES = 4096;

/** 复测参数（PROBE-PLAN）：仅瞬态失败同 URL 复测 1 次（总 2 次 Range 请求），受共享预算约束 */
export const LIVENESS_RETRY_BACKOFF_MS = 150;
export const LIVENESS_RETRY_BUDGET_MS = 1650;
export const LIVENESS_RETRY_MIN_PROBE_MS = 200;

function truncateDiagValue(value: string | null, maxLen = 40): string | null {
  if (value == null) {
    return null;
  }
  return value.length > maxLen ? `${value.slice(0, maxLen)}…` : value;
}

/** 网易 outer 假链的确定性终点：302 落到 music.163.com/404 的 HTML 页（PROBE-PLAN 实证） */
export function isNeteaseOuter404Final(finalUrl: string | null): boolean {
  if (!finalUrl) {
    return false;
  }
  try {
    const parsed = new URL(finalUrl);
    return parsed.hostname === "music.163.com" && parsed.pathname.replace(/\/+$/, "").startsWith("/404");
  } catch {
    return false;
  }
}

/** 非音频体前缀分类（PROBE-PLAN）：只记分类，不输出原始字节 */
function classifyBodyPrefix(buffer: ArrayBuffer, bytesRead: number): string {
  if (bytesRead === 0) {
    return "empty";
  }
  const first = new Uint8Array(buffer, 0, 1)[0];
  if (first === 0x3c) {
    return "<"; // HTML 错误页（<!DOCTYPE / <html> 等）
  }
  if (first === 0x7b) {
    return "{"; // JSON 错误体
  }
  return "unknown";
}

/** 默认验活实现（Worker fetch）：HEAD 布尔 + 结构化 Range 探测（状态与字节证据单次合并） */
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

  // 单次 Range GET：状态、关键响应头、前缀字节与失败分类合并为一条结构化结果（PROBE-PLAN）。
  // 不做跨调用缓存：瞬态失败必须真实复测（重试失败不得被单次缓存吞掉），复测即再次 fetch。
  const probeOnce = async (url: string, timeoutMs: number): Promise<ProbeAttempt> => {
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(0, timeoutMs));
    const base = {
      attempt: 0,
      retryIndex: 0,
      phase: "RANGE" as ProbePhase,
      contentType: null as string | null,
      contentRange: null as string | null,
      contentLength: null as number | null,
      bytesRead: 0,
      kind: null as AudioKind | null,
      redirected: false,
      finalHost: null as string | null,
      bodyPrefix: null as string | null,
    };
    const finish = (
      partial: Partial<ProbeAttempt> & Pick<ProbeAttempt, "status" | "outcome" | "transient">
    ): ProbeAttempt => ({ ...base, elapsedMs: Date.now() - startedAt, ...partial });
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        headers: { Range: `bytes=0-${LIVENESS_PROBE_BYTES - 1}` },
        signal: controller.signal,
        redirect: "follow",
      });
      const status = response.status;
      const contentType = response.headers.get("content-type");
      const contentRange = response.headers.get("content-range");
      const rawLength = response.headers.get("content-length");
      const declaredLength = rawLength != null ? Number(rawLength) : Number.NaN;
      const contentLength = Number.isFinite(declaredLength) ? declaredLength : null;
      const finalUrl = response.url || null;
      let finalHost: string | null = null;
      try {
        finalHost = finalUrl ? truncateDiagValue(new URL(finalUrl).host, 64) : null;
      } catch {
        finalHost = null;
      }
      const redirected = Boolean(finalUrl && finalUrl !== url);

      // 网易 outer 假链终点（music.163.com/404 HTML）：确定性拒绝，不读体、不复测
      if (isNeteaseOuter404Final(finalUrl)) {
        return finish({
          status,
          contentType,
          contentRange,
          contentLength,
          redirected,
          finalHost,
          outcome: "non_audio",
          transient: false,
        });
      }

      if (status === 200 || status === 206) {
        let buffer: ArrayBuffer;
        let bytesRead = 0;
        try {
          const read = await readBodyPrefix(response, LIVENESS_PROBE_BYTES);
          buffer = read.buffer;
          bytesRead = read.bytesRead;
        } catch {
          // 读前缀时流被中断/超时：与请求级失败同样按瞬态处理（受预算复测一次）
          const timedOut = controller.signal.aborted;
          return finish({
            status,
            contentType,
            contentRange,
            contentLength,
            redirected,
            finalHost,
            outcome: timedOut ? "timeout" : "network",
            transient: true,
          });
        }
        const kind = detectAudioKind(buffer);
        const bodyPrefix = classifyBodyPrefix(buffer, bytesRead);
        if (kind) {
          if (status === 206) {
            // 206 契约：Content-Range 以 bytes 开头且起点为 0（PROBE-PLAN 状态与字节安全边界）
            const rangeValid = !!contentRange && /^bytes\s+0-/i.test(contentRange.trim());
            if (!rangeValid) {
              return finish({
                status, contentType, contentRange, contentLength, bytesRead,
                kind, redirected, finalHost, bodyPrefix,
                outcome: "non_audio", transient: false,
              });
            }
          } else if (contentType && contentType.toLowerCase().includes("text/html")) {
            // CDN 忽略 Range 返回 200 的兼容路径：魔数命中且 Content-Type 非 HTML 才允许
            return finish({
              status, contentType, contentRange, contentLength, bytesRead,
              kind, redirected, finalHost, bodyPrefix,
              outcome: "non_audio", transient: false,
            });
          }
          return finish({
            status, contentType, contentRange, contentLength, bytesRead,
            kind, redirected, finalHost, bodyPrefix,
            outcome: "accepted", transient: false,
          });
        }
        // 魔数未识别：HTML/JSON 前缀确定性拒绝；空体/短体/unknown 视为瞬态，允许一次受预算复测
        const deterministic = bodyPrefix === "<" || bodyPrefix === "{";
        return finish({
          status, contentType, contentRange, contentLength, bytesRead,
          kind: null, redirected, finalHost, bodyPrefix,
          outcome: "non_audio", transient: !deterministic,
        });
      }

      if (status >= 200 && status < 300) {
        // 2xx 但非 200/206（如 204）：状态契约不满足，确定性拒绝（最终通过要求 200/206）
        return finish({
          status, contentType, contentRange, contentLength, redirected, finalHost,
          outcome: "http", transient: false,
        });
      }
      // 429/5xx → 瞬态（受预算复测一次）；404/410、其余 4xx、最终 3xx/1xx → 确定性拒绝
      const transient = status === 429 || status >= 500;
      return finish({
        status, contentType, contentRange, contentLength, redirected, finalHost,
        outcome: "http", transient,
      });
    } catch {
      const timedOut = controller.signal.aborted;
      return finish({ status: null, outcome: timedOut ? "timeout" : "network", transient: true });
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    quickHead: (url, timeoutMs) => requestLike(url, "HEAD", timeoutMs),
    probe: probeOnce,
    // 旧布尔接口保持可用（自定义调用方/测试桩兼容）；默认编排已改走 probe 结构化路径
    rangeCheck: async (url, timeoutMs) => {
      const result = await probeOnce(url, timeoutMs);
      return result.status !== null && result.status >= 200 && result.status < 400;
    },
    byteCheck: async (url, timeoutMs) => (await probeOnce(url, timeoutMs)).outcome === "accepted",
    probeKind: async (url, timeoutMs) => {
      const result = await probeOnce(url, timeoutMs);
      return result.outcome === "accepted" ? result.kind : null;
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
  /** 结构化验活摘要（PROBE-PLAN）：最多 2 次 Range 尝试 + 1 条 HEAD 摘要，按序排列 */
  attempts?: ProbeAttempt[];
  /** 是否执行过一次复测（诊断） */
  retried?: boolean;
}

/** 共享验活预算（PROBE-PLAN 总预算）：初次验活（HEAD+首试）整体 ≤ timeoutMs，复测最多追加 LIVENESS_RETRY_BUDGET_MS */
interface StructuredVerifyBudget {
  ok: boolean;
  headStatusOk: boolean | null;
  attempts: ProbeAttempt[];
  /** 是否执行过一次复测（诊断） */
  retried: boolean;
}

/** 结构化验活核心（PROBE-PLAN 后端验活设计）：HEAD 诊断 + 单次合并 Range 探测，仅瞬态失败复测 1 次 */
async function verifyUrlLiveStructured(
  url: string,
  config: LivenessConfig,
  timeoutMs: number,
  options: VerifyOptions = {}
): Promise<StructuredVerifyBudget> {
  const attempts: ProbeAttempt[] = [];
  const probe = config.probe;
  if (!probe) {
    // 类型上不可达：verifyUrlLive/verifyUrlLiveDetailed 已保证 probe 存在
    return { ok: false, headStatusOk: null, attempts, retried: false };
  }
  // 共享 deadline：HEAD 与首次 Range 共用初次预算（1.5s），复测最多追加 1.65s（150ms 退避 + 1.5s 探测）
  const startedAt = Date.now();
  const initialDeadline = startedAt + timeoutMs;
  const totalDeadline = initialDeadline + LIVENESS_RETRY_BUDGET_MS;

  const headStartedAt = Date.now();
  let headOk = false;
  try {
    headOk = await config.quickHead(url, Math.max(1, initialDeadline - Date.now()));
  } catch {
    headOk = false;
  }
  attempts.push({
    attempt: 0,
    phase: "HEAD",
    elapsedMs: Date.now() - headStartedAt,
    status: null,
    contentType: null,
    contentRange: null,
    contentLength: null,
    bytesRead: 0,
    kind: null,
    redirected: false,
    finalHost: null,
    bodyPrefix: null,
    outcome: headOk ? "accepted" : "http",
    transient: false,
    retryIndex: 0,
  } satisfies ProbeAttempt);

  const runRangeAttempt = async (retryIndex: number): Promise<ProbeAttempt> => {
    const cap =
      retryIndex === 0
        ? initialDeadline - Date.now() // 首试受初次预算约束
        : Math.min(timeoutMs, totalDeadline - Date.now()); // 复测受追加预算约束
    if (cap <= 0) {
      // 预算已耗尽：记一条超时摘要，不再发起真实请求
      return {
        attempt: retryIndex + 1,
        phase: "RANGE",
        elapsedMs: 0,
        status: null,
        contentType: null,
        contentRange: null,
        contentLength: null,
        bytesRead: 0,
        kind: null,
        redirected: false,
        finalHost: null,
        bodyPrefix: null,
        outcome: "timeout",
        transient: true,
        retryIndex,
      };
    }
    const result = await probe(url, cap);
    return { ...result, attempt: retryIndex + 1, retryIndex };
  };

  const first = await runRangeAttempt(0);
  attempts.push(first);
  let finalAttempt = first;
  let retried = false;
  if (first.outcome !== "accepted" && first.transient && options.allowTransientRetry !== false) {
    const retryWindow = totalDeadline - Date.now() - LIVENESS_RETRY_BACKOFF_MS;
    if (retryWindow >= LIVENESS_RETRY_MIN_PROBE_MS) {
      await new Promise((resolve) => setTimeout(resolve, LIVENESS_RETRY_BACKOFF_MS));
      finalAttempt = await runRangeAttempt(1);
      attempts.push(finalAttempt);
      retried = true;
    }
  }

  return {
    ok: finalAttempt.outcome === "accepted",
    headStatusOk: headOk,
    attempts,
    retried,
  };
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
  // - 结构化 probe（默认 config）：单次合并探测，仅瞬态失败受预算复测一次，终判仍为魔数；
  // - 无 byteCheck 的自定义 config（旧测试桩/调用方）保持纯状态语义（L1→L2）。
  if (!config.byteCheck) {
    if (await config.quickHead(url, timeoutMs)) {
      return true;
    }
    return config.rangeCheck(url, timeoutMs);
  }
  if (!config.probe) {
    // HEAD 成功仍要过字节校验（HEAD 200 的 HTML 假链接）；HEAD 失败时 L2 GET 兜底
    if (!(await config.quickHead(url, timeoutMs))) {
      if (!(await config.rangeCheck(url, timeoutMs))) {
        return false;
      }
    }
    return config.byteCheck(url, timeoutMs);
  }
  return (await verifyUrlLiveStructured(url, config, timeoutMs)).ok;
}

/** 结构化验活选项（PROBE-PLAN）：网易 outer 自身按单次验活，显式关闭瞬态复测 */
export interface VerifyOptions {
  /** true（默认）= 瞬态失败同 URL 复测 1 次；false = 单次验活，不重试 */
  allowTransientRetry?: boolean;
}

/**
 * 带细分结果的验活（FIX2-PLAN T1.4）：仅当 config.byteCheck 存在时给出 L1/L2/L3 明细，
 * 用于区分"状态不可用"（后端不可达/限流）与"状态可用但非音频"（outer 假活链被正确拦截）。
 * PROBE-PLAN：默认 config 走结构化探测（状态+字节证据单次合并，仅瞬态失败复测 1 次）；
 * 自定义 config（无 probe）保持旧三段布尔编排；allowTransientRetry=false 时关闭复测。
 */
export async function verifyUrlLiveDetailed(
  url: string,
  fetchImpl: typeof fetch,
  config: LivenessConfig = defaultLivenessConfig(fetchImpl),
  timeoutMs = VERIFY_TIMEOUT_MS,
  options: VerifyOptions = {}
): Promise<LivenessDetail> {
  const invalid: LivenessDetail = { ok: false, headStatusOk: null, probeStatusOk: null, kind: null };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return invalid;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return invalid;
  }
  if (!config.byteCheck) {
    const ok = await verifyUrlLive(url, fetchImpl, config, timeoutMs);
    return { ok, headStatusOk: null, probeStatusOk: null, kind: null };
  }
  if (!config.probe) {
    const headStatusOk = await config.quickHead(url, timeoutMs);
    const probeStatusOk = await config.rangeCheck(url, timeoutMs);
    if (!probeStatusOk) {
      return { ok: false, headStatusOk, probeStatusOk, kind: null };
    }
    const byteOk = await config.byteCheck(url, timeoutMs);
    const kindLabel = config.probeKind ? await config.probeKind(url, timeoutMs) : null;
    return { ok: byteOk, headStatusOk, probeStatusOk, kind: byteOk ? kindLabel : null };
  }

  const structured = await verifyUrlLiveStructured(url, config, timeoutMs, {
    allowTransientRetry: options.allowTransientRetry !== false,
  });
  const rangeAttempts = structured.attempts.filter((a) => a.phase === "RANGE");
  const finalAttempt = rangeAttempts[rangeAttempts.length - 1] ?? null;
  return {
    ok: structured.ok,
    headStatusOk: structured.headStatusOk,
    probeStatusOk: finalAttempt ? finalAttempt.status !== null && finalAttempt.status < 400 : null,
    kind: structured.ok && finalAttempt ? finalAttempt.kind : null,
    attempts: structured.attempts,
    retried: structured.retried,
  };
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
  /** 传出验活结构化摘要（PROBE-PLAN 诊断）：成功与失败都带回，最多 2 次 Range 尝试 + 1 条 HEAD */
  onLivenessAttempts?: (attempts: ProbeAttempt[]) => void;
}

/**
 * LX 播放链接获取主入口：
 * 加载源 →（预算内）调用 handler → Promise.race 总超时兜底 → 验活。
 * 任一环节失败返回 null，由 proxy.ts 走网易 outer 兜底（NOGD：不再降级 GD）。
 */
export async function fetchLxUrl(params: FetchLxUrlParams): Promise<string | null> {
  const log = params.log || (() => {});
  const sourceKey = params.sourceKey || resolveSourceKey(params.env) || DEFAULT_LX_SOURCE;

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
  // 本次取链归属本源：handleMusicUrlRequest 按 activeSourceKey 从登记表路由 handler
  // （双源共存于同一垫片实例，不设置会取到上一次活动的源）
  shim.activeSourceKey = sourceKey;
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
  if (params.onLivenessAttempts) {
    params.onLivenessAttempts(detail.attempts ?? []);
  }
  if (!detail.ok) {
    const lastOutcome =
      (detail.attempts ?? []).filter((a) => a.phase === "RANGE").slice(-1)[0]?.outcome ?? "unknown";
    log(
      `[LX] 验活失败: headOk=${fmtBool(detail.headStatusOk)}, probeOk=${fmtBool(detail.probeStatusOk)}, kind=${detail.kind ?? "未识别"}, outcome=${lastOutcome}${detail.retried ? ",复测1次仍失败" : ""}（音频魔数校验拒绝），降级: ${url.slice(0, 140)}`
    );
    return null;
  }

  log(
    `[LX] 验活通过: kind=${detail.kind ?? "未知"}, headOk=${fmtBool(detail.headStatusOk)}, probeOk=${fmtBool(detail.probeStatusOk)}${detail.retried ? ",复测1次后通过" : ""}, 总耗时 ${Date.now() - startedAt}ms: ${url.slice(0, 140)}`
  );
  return url;
}

function fmtBool(value: boolean | null): string {
  return value === null ? "-" : value ? "true" : "false";
}

/** 验活探测摘要行（PROBE-PLAN 诊断字段）：每条 Range 尝试一行（最多 2 条），字段截断防日志泄漏 */
export function formatProbeAttemptLines(attempts: ProbeAttempt[] | undefined | null): string[] {
  if (!attempts || attempts.length === 0) {
    return [];
  }
  return attempts
    .filter((item) => item.phase === "RANGE")
    .slice(0, 2)
    .map(
      (item) =>
        `[LX] 验活探测 #${item.attempt} phase=${item.phase} status=${item.status ?? "-"} ct=${truncateDiagValue(item.contentType) ?? "-"} cr=${truncateDiagValue(item.contentRange) ?? "-"} len=${item.contentLength ?? "-"} read=${item.bytesRead} kind=${item.kind ?? "未识别"} host=${item.finalHost ?? "-"} prefix=${item.bodyPrefix ?? "-"} outcome=${item.outcome} elapsed=${item.elapsedMs}ms retry=${item.retryIndex}`
    );
}
