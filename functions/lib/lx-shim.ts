/**
 * LX Music 自定义源在 Pages Functions 环境的兼容垫片
 *
 * 模拟洛雪宿主注入的 globalThis.lx 接口（on/send/request/EVENT_NAMES/version/env/utils）。
 * 网络请求统一走传入的 fetchImpl（Worker 环境即全局 fetch），保证源脚本网络行为可审计。
 *
 * request 契约（按 yinyueyuan v1.0.5 实测校准；ALLINONE 方案对 pdone allinone v1.0.0
 * 的 src/http.js 逐行核验为同一契约：lx.request(url, options, callback) 位置签名，
 * callback(error, { statusCode, body, headers? })，body 恒为字符串，脚本自行 JSON 解析；
 * 脚本读取返回值仅当作 abort 函数（typeof 判断），垫片返回 Promise 会被安全跳过）：
 *   lx.request(url, { method?, timeout?, headers?, body? }, callback)
 *   callback(error, { statusCode, body, headers? })   // body 恒为字符串，脚本自行解析
 *
 * handler 契约（按 yinyueyuan v1.0.5 实测校准）：
 *   lx.on('request', ({ action, source, info }) => Promise<url 字符串 | { url }>)
 *   脚本的 getMusicUrl 直接 return 纯 URL 字符串；handleMusicUrlRequest
 *   将两种返回形状统一归一为 { url }，宿主（wrapper/proxy.ts）只消费 { url }。
 *
 * 多源注册（ALLINONE 方案 5.3/5.4）：同一垫片实例可被多个固定版本源脚本顶层
 * registerSource 登记（jiaru1 旧源 + pdone allinone 新源，回滚需要双入口并存）；
 * requestHandler getter 仍返回"当前活动源"的 handler（defaultSourceKey 或最新注册），
 * handleMusicUrlRequest 按 activeSourceKey 消费，保证按 sourceKey 精确路由。
 *
 * 超时控制（PLAN.md 2.4.1）：
 * - 源脚本每个后端请求自带 timeout=5000；垫片将其钳制到 maxRequestTimeoutMs（默认 2s），
 *   避免 19+ 后端串行时最坏耗时逼近 100s。
 * - handleMusicUrlRequest 调用期间可设总预算 budgetMs：超时后垫片对后续 lx.request
 *   立即报错（fail-fast），源脚本后端链迅速走完并抛错，由 proxy.ts 降级 GD。
 */

export interface LxRequestOptions {
  url?: string;
  headers?: Record<string, string>;
  method?: string;
  body?: string;
  timeout?: number;
  [key: string]: unknown;
}

export interface LxResponseLike {
  statusCode: number;
  body: unknown;
  headers?: Record<string, string>;
}

export type LxRequestCallback = (error: Error | null, response?: LxResponseLike) => void;

/** 源脚本 handler：LX 协议返回纯 URL 字符串，兼容返回 { url } 的写法 */
export type LxRequestHandler = (data: {
  action: string;
  source: string;
  info: { musicInfo: Record<string, unknown>; type: string };
}) => Promise<string | { url: string }>;

export type LxEventHandler = (data: unknown) => void;

export const EVENT_NAMES = Object.freeze({
  request: "request",
  inited: "inited",
  updateAlert: "updateAlert",
});

const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
/** 未设置 maxRequestTimeoutMs 时不做钳制 */
const UNLIMITED = Number.POSITIVE_INFINITY;

export interface LxShimOptions {
  /** 单个 lx.request 的最大耗时（钳制源脚本传入的 timeout） */
  maxRequestTimeoutMs?: number;
  log?: (message: string, ...rest: unknown[]) => void;
}

export class LxShim {
  /** 当前活动源（LX_SOURCES key）与按源登记的 handler/inited（多源注册） */
  activeSourceKey: string | null = null;
  private readonly sourceRegistry = new Map<
    string,
    {
      requestHandler: LxRequestHandler;
      initedPayload: LxShim["initedPayload"];
      registeredAt: number;
    }
  >();
  /** 最新一次 on('request') 登记（单源脚本的直接赋值语义保持不变） */
  requestHandler: LxRequestHandler | null = null;
  /**
   * 源脚本在 on('request') 之前 send('inited') 时的暂存（ALLINONE 方案 5.3）：
   * 登记 handler 时由 registerSource 收养，避免 inited 丢失。
   */
  private readonly pendingInited = new Map<string, LxShim["initedPayload"]>();
  initedPayload: {
    status?: boolean;
    sources?: Record<string, { name?: string; actions?: string[]; qualitys?: string[] }>;
    [key: string]: unknown;
  } | null = null;

  private readonly eventHandlers: Record<string, LxEventHandler[]> = {};
  /** 当前 handleMusicUrlRequest 调用的总预算截止时间（0 = 无预算） */
  private budgetDeadlineMs = 0;
  /** 是否有 handleMusicUrlRequest 在执行中（单例垫片的并发标记） */
  private handlerBusy = false;
  /** handleMusicUrlRequest 期间发出的 lx.request 统计（FIX-PLAN P0 观测） */
  private _requestCount = 0;
  private _failedRequestCount = 0;
  private _inFlightRequests = 0;
  private _maxInFlightRequests = 0;
  /** 最近后端请求结果滚动记录（诊断用，每请求一条，保留最近 30 条） */
  private _recentRequestOutcomes: string[] = [];
  /**
   * 统计代际（FIX2-PLAN P1）：race/预算超时返回后，已发起的后端请求仍在飞，
   * 其完成事件不得计入下一次调用的统计。resetRequestStats 递增代际，
   * performRequest 只把"发起时代际 === 当前代际"的完成计入统计与样本。
   */
  private _generation = 0;

  /** 本次 handleMusicUrlRequest 调用发出的请求数 */
  get requestCount(): number {
    return this._requestCount;
  }

  /** 其中失败（网络错误/超时/预算耗尽/上游非 2xx）的请求数 */
  get failedRequestCount(): number {
    return this._failedRequestCount;
  }

  /** 并发峰值（真并行时 >1；串行链恒为 1） */
  get maxInFlightRequests(): number {
    return this._maxInFlightRequests;
  }

  /**
   * 最近后端请求结果滚动记录（FIX2-PLAN T1.3 诊断）：
   * 形如 "host=200"、"host=timeout"、"host=403"。区分"全部超时/4xx"（假说 A：
   * Worker 出口被限流/拒绝）与"有 2xx 但终判失败"（假说 C：验活/映射）。
   */
  get recentRequestOutcomes(): string[] {
    return [...this._recentRequestOutcomes];
  }

  /** 重置统计（每次 handleMusicUrlRequest 前由 wrapper 调用） */
  resetRequestStats(): void {
    this._generation += 1;
    this._requestCount = 0;
    this._failedRequestCount = 0;
    this._inFlightRequests = 0;
    this._maxInFlightRequests = 0;
    this._recentRequestOutcomes = [];
  }

  constructor(
    private fetchImpl: typeof fetch,
    private readonly options: LxShimOptions = {}
  ) {}

  /**
   * 单例垫片的每请求配置（FIX2-PLAN P1）。
   * workerd 禁止 new Function/eval（预览实测 EvalError），源脚本改为构建期模块化执行，
   * 垫片只能创建一次；每次取链按请求的 env / 调用方注入 fetchImpl 与日志通道。
   */
  configure(opts: {
    fetchImpl?: typeof fetch;
    maxRequestTimeoutMs?: number;
    log?: (message: string, ...rest: unknown[]) => void;
  }): void {
    if (opts.fetchImpl) {
      this.fetchImpl = opts.fetchImpl;
    }
    if (opts.maxRequestTimeoutMs != null) {
      (this.options as { maxRequestTimeoutMs?: number }).maxRequestTimeoutMs =
        opts.maxRequestTimeoutMs;
    }
    if (opts.log) {
      (this.options as { log?: LxShimOptions["log"] }).log = opts.log;
    }
  }

  /** 注入源脚本沙箱的 lx 对象 */
  get api(): Record<string, unknown> {
    const api: Record<string, unknown> = {
      version: "2.0.0",
      env: "web",
      EVENT_NAMES,
      on: (event: string, handler: LxRequestHandler | LxEventHandler) => this.on(event, handler),
      send: (event: string, data: unknown) => this.send(event, data),
      request: (
        urlOrOptions: string | LxRequestOptions,
        requestOptions?: LxRequestOptions,
        callback?: LxRequestCallback
      ) => this.request(urlOrOptions, requestOptions, callback),
      utils: {
        crypto: {
          md5: (value: string) => md5Hex(value),
          // allinone v1.0.0 网易官方 eapi 后端使用（src/providers/wy.js buildWyEapi）
          aesEncrypt: (value: string, algorithm: string, key: string) =>
            aesEcbEncryptToBytes(value, algorithm, key),
        },
        buffer: {
          from: (value: string, encoding?: string) =>
            encoding === "base64" ? bytesFromBase64(value) : utf8Bytes(value),
          bufToString: (buf: Uint8Array, encoding?: string) =>
            encoding === "base64"
              ? bytesToBase64(buf)
              : encoding === "hex"
                ? bytesToHex(buf)
                : bytesToUtf8(buf),
        },
      },
    };
    // api 是每次访问新建的普通对象；挂非枚举标记，供后加载的源模块（lx-shim-pdone-singleton）
    // 识别并复用同一垫片实例，避免双实例双登记
    Object.defineProperty(api, "__lxShimInstance", { value: this, enumerable: false });
    return api;
  }

  on(event: string, handler: LxRequestHandler | LxEventHandler): void {
    if (event === EVENT_NAMES.request) {
      const requestHandler = handler as LxRequestHandler;
      // 源脚本顶层执行期间归属由 singleton 模块切换（activeSourceKey）；
      // 未知归属（直接调用垫片、旧测试）落入 "__default__" 槽位
      this.registerSource(this.activeSourceKey || "__default__", requestHandler);
      this.requestHandler = requestHandler;
      return;
    }
    (this.eventHandlers[event] ||= []).push(handler as LxEventHandler);
  }

  /**
   * 多源登记（ALLINONE 方案 5.3）：静态模块按 sourceKey 归属源脚本
   * 顶层执行期间发出的 on('request')/send('inited', ...)。
   * 同 key 重复执行（热重载/测试重复 import）以最后一次为准；未知 key 的
   * 顶层执行落入 "__default__" 槽位，行为与旧单源语义一致。
   */
  registerSource(sourceKey: string, handler: LxRequestHandler): void {
    // 收养暂存的 inited（源脚本先 send('inited') 后 on('request') 的顺序）
    const initedPayload = this.pendingInited.get(sourceKey) ?? this.sourceRegistry.get(sourceKey)?.initedPayload ?? this.initedPayload;
    this.sourceRegistry.set(sourceKey, {
      requestHandler: handler,
      initedPayload,
      registeredAt: Date.now(),
    });
    this.pendingInited.delete(sourceKey);
  }

  /** 按 LX_SOURCES key 取已登记源（未登记返回 null） */
  getSourceRegistration(sourceKey: string): { requestHandler: LxRequestHandler; initedPayload: LxShim["initedPayload"] } | null {
    const entry = this.sourceRegistry.get(sourceKey);
    if (!entry) {
      return null;
    }
    return { requestHandler: entry.requestHandler, initedPayload: entry.initedPayload };
  }

  send(event: string, data: unknown): void {
    if (event === EVENT_NAMES.inited) {
      const payload = data as LxShim["initedPayload"];
      this.initedPayload = payload;
      // 按 top-level 执行归属登记（wrapper 按双源 key 精确激活）
      const key = this.activeSourceKey || "__default__";
      if (this.sourceRegistry.has(key)) {
        this.sourceRegistry.set(key, {
          ...this.sourceRegistry.get(key)!,
          initedPayload: payload,
        });
      } else {
        // on('request') 未到：暂存，registerSource 收养
        this.pendingInited.set(key, payload);
      }
      this.log(
        `[LX] 源初始化完成，平台: ${Object.keys(payload?.sources || {}).join(",") || "无"}`
      );
    }
    // updateAlert 等其余事件在服务端无宿主接收，忽略
  }

  /**
   * lx.request：Node 风格回调 + Promise 双形态。
   * 源脚本固定使用回调形态；无回调时返回 Promise<never>（reject 语义同回调 error）。
   */
  request(
    urlOrOptions: string | LxRequestOptions,
    requestOptions?: LxRequestOptions,
    callback?: LxRequestCallback
  ): Promise<LxResponseLike> {
    const options: LxRequestOptions =
      typeof urlOrOptions === "string" ? { ...requestOptions, url: urlOrOptions } : { ...urlOrOptions };

    const run = this.performRequest(options);

    if (typeof callback === "function") {
      run.then(
        (response) => callback(null, response),
        (error: Error) => callback(error)
      );
    }
    return run;
  }

  private async performRequest(options: LxRequestOptions): Promise<LxResponseLike> {
    const url = String(options.url || "");
    if (!url) {
      throw new Error("[LX] request 缺少 url");
    }

    // 总预算 fail-fast：超预算后不再发起新的后端请求
    if (this.budgetDeadlineMs && Date.now() >= this.budgetDeadlineMs) {
      throw new Error("[LX] 总预算已耗尽，快速失败");
    }

    const method = (options.method || "GET").toUpperCase();
    const scriptTimeout = Number(options.timeout) || DEFAULT_REQUEST_TIMEOUT_MS;
    const clamp = this.options.maxRequestTimeoutMs ?? UNLIMITED;
    const timeoutMs = Math.max(0, Math.min(scriptTimeout, clamp));

    const headers = new Headers(options.headers || {});
    if (options.body != null && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/x-www-form-urlencoded");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    let host = "";
    try {
      host = new URL(url).host;
    } catch {
      host = url.slice(0, 40);
    }
    const generation = this._generation;
    this._requestCount += 1;
    this._inFlightRequests += 1;
    this._maxInFlightRequests = Math.max(this._maxInFlightRequests, this._inFlightRequests);
    try {
      const response = await this.fetchImpl(url, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : options.body,
        signal: controller.signal,
      } as RequestInit);

      const bodyText = await response.text();
      const durationMs = Date.now() - startedAt;
      const ok = response.status >= 200 && response.status < 300;
      // race/预算超时后 resetRequestStats 已推进代际：迟到的完成不计入新调用统计
      if (generation === this._generation) {
        if (!ok) {
          this._failedRequestCount += 1;
        }
        this._recentRequestOutcomes.push(`${host}=${response.status}`);
        if (this._recentRequestOutcomes.length > 30) {
          this._recentRequestOutcomes.shift();
        }
      }
      this.log(`[LX] 后端请求 ${host} ${ok ? "✓" : "✗"} HTTP ${response.status} ${durationMs}ms`);

      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value: string, key: string) => {
        responseHeaders[key] = value;
      });
      return {
        statusCode: response.status,
        body: bodyText,
        headers: responseHeaders,
      };
    } catch (error) {
      // 网络错误/超时统一抛出，源脚本按"该后端失败"处理并尝试下一个
      const durationMs = Date.now() - startedAt;
      const message = error instanceof Error ? error.message : String(error);
      const timedOut = message.includes("abort") || message.includes("Abort");
      if (generation === this._generation) {
        this._failedRequestCount += 1;
        this._recentRequestOutcomes.push(`${host}=${timedOut ? "timeout" : "error"}`);
        if (this._recentRequestOutcomes.length > 30) {
          this._recentRequestOutcomes.shift();
        }
      }
      this.log(
        `[LX] 后端请求 ${host} ✗ ${durationMs}ms (${timedOut ? "timeout" : message})`
      );
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      this._inFlightRequests -= 1;
      clearTimeout(timer);
    }
  }

  /**
   * 执行源脚本注册的 musicUrl 处理器（带总预算）。
   *
   * 并发安全说明：垫片是模块级单例（workerd 禁止 new Function，源脚本改为构建期
   * 模块化执行后只能加载一次），同一 isolate 的并发取链共用一个 budgetDeadlineMs。
   * 全局预算常量（LX_TOTAL_TIMEOUT_MS）下并发覆盖无副作用；若预算配置不同，
   * 串行化等待前一调用结束，保证每个调用拿到完整预算窗口。
   */
  async handleMusicUrlRequest(
    source: string,
    musicInfo: Record<string, unknown>,
    quality: string,
    opts: { budgetMs?: number } = {}
  ): Promise<{ url: string }> {
    if (
      this.handlerBusy &&
      opts.budgetMs &&
      opts.budgetMs > 0 &&
      this.budgetDeadlineMs > Date.now() + opts.budgetMs
    ) {
      // 上一调用的预算窗口延伸到本调用之后：等它结束再计时，避免本调用预算被截短
      while (this.handlerBusy && this.budgetDeadlineMs > Date.now()) {
        const waitMs = Math.min(50, Math.max(1, this.budgetDeadlineMs - Date.now()));
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
    if (opts.budgetMs && opts.budgetMs > 0) {
      this.budgetDeadlineMs = Date.now() + opts.budgetMs;
    }
    this.handlerBusy = true;
    try {
      // 多源路由：activeSourceKey 命中已登记源时用其 handler，否则用最新 on('request') 登记
      const activeHandler =
        (this.activeSourceKey && this.getSourceRegistration(this.activeSourceKey)?.requestHandler) ||
        this.requestHandler;
      if (!activeHandler) {
        throw new Error("[LX] 源未初始化（缺少 request handler）");
      }
      const raw = await activeHandler({
        action: "musicUrl",
        source,
        info: { musicInfo, type: quality },
      });
      // yinyueyuan v1.0.5 的 getMusicUrl 返回纯 URL 字符串；兼容 { url } 写法，统一归一
      if (typeof raw === "string") {
        return { url: raw };
      }
      if (raw && typeof raw.url === "string") {
        return raw;
      }
      throw new Error("[LX] 源 handler 返回了无法识别的结果");
    } finally {
      this.handlerBusy = false;
      this.budgetDeadlineMs = 0;
    }
  }

  private log(message: string, ...rest: unknown[]): void {
    if (this.options.log) {
      this.options.log(message, ...rest);
    }
  }
}

export function createLxShim(fetchImpl: typeof fetch, options?: LxShimOptions): LxShim {
  return new LxShim(fetchImpl, options);
}

// ---------- 最小 hash/编码实现（源脚本 FishAPI 使用 md5；其余为协议兼容项） ----------

function utf8Bytes(input: string): Uint8Array {
  return new TextEncoder().encode(input);
}

function bytesToUtf8(buf: Uint8Array): string {
  return new TextDecoder().decode(buf);
}

function bytesFromBase64(value: string): Uint8Array {
  const binary = globalThis.atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(buf: Uint8Array): string {
  let binary = "";
  for (const byte of buf) binary += String.fromCharCode(byte);
  return globalThis.btoa(binary);
}

function bytesToHex(buf: Uint8Array): string {
  let hex = "";
  for (const byte of buf) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** 纯 JS MD5（RFC 1321），Worker 环境无同步 crypto.createHash */
export function md5Hex(input: string): string {
  const bytes = utf8Bytes(input);
  const originalLength = bytes.length;
  const bitLen = originalLength * 8;

  const paddedWords = new Uint32Array((((originalLength + 8) >> 6) + 1) * 16);
  for (let i = 0; i < originalLength; i++) {
    paddedWords[i >> 2] |= bytes[i] << ((i % 4) * 8);
  }
  paddedWords[originalLength >> 2] |= 0x80 << ((originalLength % 4) * 8);
  paddedWords[paddedWords.length - 2] = bitLen >>> 0;
  paddedWords[paddedWords.length - 1] = Math.floor(bitLen / 4294967296) >>> 0;

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  }
  const rotl = (x: number, c: number) => ((x << c) | (x >>> (32 - c))) >>> 0;

  for (let chunk = 0; chunk < paddedWords.length; chunk += 16) {
    const M = paddedWords.subarray(chunk, chunk + 16);
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + rotl(F, S[i])) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  [a0, b0, c0, d0].forEach((word, index) => {
    out[index * 4] = word & 0xff;
    out[index * 4 + 1] = (word >>> 8) & 0xff;
    out[index * 4 + 2] = (word >>> 16) & 0xff;
    out[index * 4 + 3] = (word >>> 24) & 0xff;
  });
  return toHex(out);
}

// ---------- AES-128-ECB（PKCS7）纯 JS 实现 ----------
// allinone v1.0.0 网易官方 eapi 后端（src/providers/wy.js buildWyEapi）同步调用
// utils.crypto.aesEncrypt；WebCrypto subtle 全异步且不支持 ECB，故用纯 JS 实现。
// 仅实现取链所需的 AES-128 加密方向（encrypt-only），非对称/解密不涉及。

function gf256Mul(a: number, b: number): number {
  let result = 0;
  for (let bit = 0; bit < 8; bit += 1) {
    if (b & 1) {
      result ^= a;
    }
    const highBit = a & 0x80;
    a = (a << 1) & 0xff;
    if (highBit) {
      a ^= 0x1b;
    }
    b >>= 1;
  }
  return result;
}

/** AES S-box：GF(2^8) 乘法逆元 + 仿射变换程序化生成（避免手抄 256 项表的笔误） */
const AES_SBOX = (() => {
  const sbox = new Uint8Array(256);
  // 0 无 GF(2^8) 乘法逆元：仿射变换作用于 0 得 0x63
  sbox[0] = 0x63;
  for (let value = 1; value < 256; value += 1) {
    let inverse = 0;
    for (let candidate = 1; candidate < 256; candidate += 1) {
      if (gf256Mul(value, candidate) === 1) {
        inverse = candidate;
        break;
      }
    }
    let transformed = 0;
    for (let bit = 0; bit < 8; bit += 1) {
      const bitValue =
        ((inverse >> bit) & 1) ^
        ((inverse >> ((bit + 4) % 8)) & 1) ^
        ((inverse >> ((bit + 5) % 8)) & 1) ^
        ((inverse >> ((bit + 6) % 8)) & 1) ^
        ((inverse >> ((bit + 7) % 8)) & 1) ^
        ((0x63 >> bit) & 1);
      transformed |= bitValue << bit;
    }
    sbox[value] = transformed;
  }
  return sbox;
})();

const AES_RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

/** AES-128 密钥扩展：11 组 16 字节轮密钥（rk[4c + r] = 第 c 字的 r 字节） */
function aesExpandKey128(key: Uint8Array): Uint8Array[] {
  const words = new Uint32Array(44);
  for (let i = 0; i < 4; i += 1) {
    words[i] = (key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3];
  }
  for (let i = 4; i < 44; i += 1) {
    let temp = words[i - 1];
    if (i % 4 === 0) {
      temp = ((temp << 8) | (temp >>> 24)) >>> 0; // RotWord
      temp =
        ((AES_SBOX[(temp >>> 24) & 0xff] << 24) |
          (AES_SBOX[(temp >>> 16) & 0xff] << 16) |
          (AES_SBOX[(temp >>> 8) & 0xff] << 8) |
          AES_SBOX[temp & 0xff]) >>>
        0; // SubWord
      temp = (temp ^ (AES_RCON[i / 4 - 1] << 24)) >>> 0;
    }
    words[i] = (words[i - 4] ^ temp) >>> 0;
  }
  const roundKeys: Uint8Array[] = [];
  for (let round = 0; round < 11; round += 1) {
    const rk = new Uint8Array(16);
    for (let word = 0; word < 4; word += 1) {
      const value = words[round * 4 + word];
      rk[4 * word] = (value >>> 24) & 0xff;
      rk[4 * word + 1] = (value >>> 16) & 0xff;
      rk[4 * word + 2] = (value >>> 8) & 0xff;
      rk[4 * word + 3] = value & 0xff;
    }
    roundKeys.push(rk);
  }
  return roundKeys;
}

function aesEncryptBlock(state: Uint8Array, roundKeys: Uint8Array[]): void {
  const addRoundKey = (round: number) => {
    for (let i = 0; i < 16; i += 1) {
      state[i] ^= roundKeys[round][i];
    }
  };
  const subBytes = () => {
    for (let i = 0; i < 16; i += 1) {
      state[i] = AES_SBOX[state[i]];
    }
  };
  // 行 r 循环左移 r；flat 下标 i = r + 4c
  const shiftRows = () => {
    const original = state.slice();
    for (let r = 1; r < 4; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        state[r + 4 * c] = original[r + 4 * ((c + r) % 4)];
      }
    }
  };
  const mixColumns = () => {
    for (let c = 0; c < 4; c += 1) {
      const a0 = state[4 * c];
      const a1 = state[4 * c + 1];
      const a2 = state[4 * c + 2];
      const a3 = state[4 * c + 3];
      state[4 * c] = gf256Mul(a0, 2) ^ gf256Mul(a1, 3) ^ a2 ^ a3;
      state[4 * c + 1] = a0 ^ gf256Mul(a1, 2) ^ gf256Mul(a2, 3) ^ a3;
      state[4 * c + 2] = a0 ^ a1 ^ gf256Mul(a2, 2) ^ gf256Mul(a3, 3);
      state[4 * c + 3] = gf256Mul(a0, 3) ^ a1 ^ a2 ^ gf256Mul(a3, 2);
    }
  };

  addRoundKey(0);
  for (let round = 1; round <= 9; round += 1) {
    subBytes();
    shiftRows();
    mixColumns();
    addRoundKey(round);
  }
  subBytes();
  shiftRows();
  addRoundKey(10);
}

/** AES-128-ECB + PKCS7 填充加密（eapi 签名用；仅支持 16 字节密钥） */
export function aes128EcbEncrypt(plaintext: Uint8Array, key: Uint8Array): Uint8Array {
  if (key.length !== 16) {
    throw new Error("[LX] AES-128 密钥必须为 16 字节");
  }
  const roundKeys = aesExpandKey128(key);
  const padLength = 16 - (plaintext.length % 16);
  const padded = new Uint8Array(plaintext.length + padLength);
  padded.set(plaintext);
  padded.fill(padLength, plaintext.length);
  for (let offset = 0; offset < padded.length; offset += 16) {
    aesEncryptBlock(padded.subarray(offset, offset + 16), roundKeys);
  }
  return padded;
}

/** 垫片 utils.crypto.aesEncrypt 契约（LX 宿主签名：aesEncrypt(data, mode, key, iv)） */
function aesEcbEncryptToBytes(data: string, mode: string, key: string): Uint8Array {
  const normalizedMode = String(mode || "").toLowerCase();
  if (normalizedMode !== "aes-128-ecb") {
    throw new Error(`[LX] 不支持的加密模式: ${mode}`);
  }
  return aes128EcbEncrypt(utf8Bytes(String(data)), utf8Bytes(String(key)));
}
