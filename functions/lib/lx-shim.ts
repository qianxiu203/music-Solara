/**
 * LX Music 自定义源在 Pages Functions 环境的兼容垫片
 *
 * 模拟洛雪宿主注入的 globalThis.lx 接口（on/send/request/EVENT_NAMES/version/env/utils）。
 * 网络请求统一走传入的 fetchImpl（Worker 环境即全局 fetch），保证源脚本网络行为可审计。
 *
 * request 契约（按 yinyueyuan v1.0.5 实测校准）：
 *   lx.request(url, { method?, timeout?, headers?, body? }, callback)
 *   callback(error, { statusCode, body, headers? })   // body 恒为字符串，脚本自行解析
 *
 * handler 契约（按 yinyueyuan v1.0.5 实测校准）：
 *   lx.on('request', ({ action, source, info }) => Promise<url 字符串 | { url }>)
 *   脚本的 getMusicUrl 直接 return 纯 URL 字符串；handleMusicUrlRequest
 *   将两种返回形状统一归一为 { url }，宿主（wrapper/proxy.ts）只消费 { url }。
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
  requestHandler: LxRequestHandler | null = null;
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
    return {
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
        },
        buffer: {
          from: (value: string, encoding?: string) =>
            encoding === "base64" ? bytesFromBase64(value) : utf8Bytes(value),
          bufToString: (buf: Uint8Array, encoding?: string) =>
            encoding === "base64" ? bytesToBase64(buf) : bytesToUtf8(buf),
        },
      },
    };
  }

  on(event: string, handler: LxRequestHandler | LxEventHandler): void {
    if (event === EVENT_NAMES.request) {
      this.requestHandler = handler as LxRequestHandler;
      return;
    }
    (this.eventHandlers[event] ||= []).push(handler as LxEventHandler);
  }

  send(event: string, data: unknown): void {
    if (event === EVENT_NAMES.inited) {
      this.initedPayload = data as LxShim["initedPayload"];
      this.log(
        `[LX] 源初始化完成，平台: ${Object.keys(this.initedPayload?.sources || {}).join(",") || "无"}`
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
    if (!this.requestHandler) {
      throw new Error("[LX] 源未初始化（缺少 request handler）");
    }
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
      const raw = await this.requestHandler({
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
