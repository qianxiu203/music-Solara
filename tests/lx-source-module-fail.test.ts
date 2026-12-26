/**
 * 模块化源脚本执行异常测试（FIX2-PLAN P1）。
 * vi.mock 使动态 import 拒绝，模拟"打包源脚本顶层执行失败"（workerd 下真实形态）：
 * loadLxSource 必须捕获并返回 null，不得向上抛（Worker 不崩）。
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../functions/lib/lx-source-module", () => {
  throw new Error("corrupted module");
});

import { loadLxSource } from "../functions/lib/lx-source-wrapper";

function makeFetch(): typeof fetch {
  return (async () => new Response("")) as typeof fetch;
}

describe("模块化源脚本执行异常（Worker 不崩）", () => {
  it("动态 import 失败 → loadLxSource 返回 null 且日志含执行异常", async () => {
    const logs: string[] = [];
    const result = await loadLxSource("jiaru1_yinyueyuan", {}, makeFetch(), (m) => logs.push(String(m)));
    expect(result).toBeNull();
    expect(logs.some((l) => l.includes("源脚本模块执行异常"))).toBe(true);
    // 再次调用（重试路径）同样安全返回 null
    const retry = await loadLxSource("jiaru1_yinyueyuan", {}, makeFetch(), (m) => logs.push(String(m)));
    expect(retry).toBeNull();
  });
});
