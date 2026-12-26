/**
 * 取链诊断通道（FIX2-PLAN P0 可观测性）。
 *
 * 背景：预览环境没有 wrangler/tail 凭证，Worker console.log 无法在部署后直接观察。
 * 诊断日志除继续输出到 console（wrangler tail / Pages 日志可用时可见）外，
 * 由 types=url 响应以 diag 字段带回，使预览实测能直接区分：
 *   假说 A：Worker 出口被限流/拒绝（后端统计全 timeout/4xx）
 *   假说 B：LX 源未启用或加载失败（enabled=false / 源加载失败日志）
 *   假说 C：映射或验活失败（跳过日志 / 验活细分 headOk/probeOk/kind）
 *
 * diag 仅在取链响应中注入，不改变前端消费的字段（前端只读 url）。
 */

export interface DiagLog {
  (message: string, ...rest: unknown[]): void;
  /** 收集到的原始诊断行 */
  readonly lines: string[];
}

export interface DiagCompactOptions {
  maxLines?: number;
  maxLineLen?: number;
}

const DEFAULT_MAX_LINES = 40;
const DEFAULT_MAX_LINE_LEN = 300;
/** 折叠时保留的头尾行数（超出 maxLines 时各保留一半） */
function splitKeep(maxLines: number): { head: number; tail: number } {
  const half = Math.floor(maxLines / 2);
  return { head: half, tail: maxLines - half };
}

function stringifyDiagArg(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value instanceof Error) {
    return String(value);
  }
  if (typeof value === "object" && value !== null) {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function sanitizeLine(line: string): string {
  // Header/JSON 安全：去掉控制字符
  return line.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

/**
 * 创建诊断收集器：格式化并记录诊断行，同时可选转发到 console（logDebug）。
 */
export function createDiagCollector(
  lines: string[],
  forward?: (message: string, ...rest: unknown[]) => void
): DiagLog {
  const collector = ((message: string, ...rest: unknown[]) => {
    const parts = [message, ...rest.map(stringifyDiagArg)];
    const line = sanitizeLine(parts.join(" "));
    lines.push(line);
    if (forward) {
      forward(line);
    }
  }) as DiagLog;
  Object.defineProperty(collector, "lines", {
    get: () => lines,
    enumerable: true,
  });
  return collector;
}

/**
 * 折叠诊断行用于响应注入：限行数、限单行长度，超限时保留头尾并以占位行标记省略。
 */
export function compactDiagLines(rawLines: string[], options: DiagCompactOptions = {}): string[] {
  const maxLines = Math.max(1, options.maxLines ?? DEFAULT_MAX_LINES);
  const maxLineLen = Math.max(20, options.maxLineLen ?? DEFAULT_MAX_LINE_LEN);
  const lines = rawLines.map((line) => sanitizeLine(line)).filter((line) => line.length > 0);
  if (lines.length === 0) {
    return [];
  }
  const capped = lines.map((line) =>
    line.length > maxLineLen ? `${line.slice(0, maxLineLen)}…` : line
  );
  if (capped.length <= maxLines) {
    return capped;
  }
  const { head, tail } = splitKeep(maxLines);
  const omitted = capped.length - head - tail;
  return [...capped.slice(0, head), `…省略 ${omitted} 行…`, ...capped.slice(capped.length - tail)];
}
