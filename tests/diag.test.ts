import { describe, expect, it } from "vitest";
import { createDiagCollector, compactDiagLines } from "../functions/lib/diag";

describe("createDiagCollector（FIX2-PLAN P0 诊断通道）", () => {
  it("收集诊断行并同步转发到 console 通道", () => {
    const lines: string[] = [];
    const forwarded: string[] = [];
    const diag = createDiagCollector(lines, (m) => forwarded.push(m));
    diag("[LX] 取链开始 id=186016");
    diag("[LX] 后端请求统计:", "共 3 次, 失败 3 次");
    expect(lines).toEqual([
      "[LX] 取链开始 id=186016",
      "[LX] 后端请求统计: 共 3 次, 失败 3 次",
    ]);
    expect(forwarded).toEqual(lines);
  });

  it("非字符串参数被序列化，Error 取 message", () => {
    const lines: string[] = [];
    const diag = createDiagCollector(lines);
    diag("[LX] 附加", { a: 1 }, new Error("boom"));
    expect(lines[0]).toBe('[LX] 附加 {"a":1} Error: boom');
  });

  it("控制字符被清洗（响应头/JSON 安全）", () => {
    const lines: string[] = [];
    const diag = createDiagCollector(lines);
    diag("[LX] bad\u0007char\tok");
    expect(lines[0]).toBe("[LX] badchar\tok");
  });

  it("lines 属性返回同一引用（调用方持有累积数组）", () => {
    const lines: string[] = [];
    const diag = createDiagCollector(lines);
    expect(diag.lines).toBe(lines);
  });
});

describe("compactDiagLines（响应注入折叠）", () => {
  it("空输入 → 空数组", () => {
    expect(compactDiagLines([])).toEqual([]);
  });

  it("限单行长度并以省略号标记截断", () => {
    const long = "x".repeat(400);
    const out = compactDiagLines([long], { maxLineLen: 100 });
    expect(out).toHaveLength(1);
    expect(out[0].length).toBe(101); // 100 + 省略号
    expect(out[0].endsWith("…")).toBe(true);
  });

  it("超出行数时保留头尾并插入省略行", () => {
    const lines = Array.from({ length: 60 }, (_, i) => `line-${i + 1}`);
    const out = compactDiagLines(lines, { maxLines: 10 });
    expect(out).toHaveLength(11);
    expect(out[0]).toBe("line-1");
    expect(out[4]).toBe("line-5");
    expect(out[5]).toContain("省略 50 行");
    expect(out[10]).toBe("line-60");
  });

  it("空行被过滤", () => {
    expect(compactDiagLines(["a", "", "b"])).toEqual(["a", "b"]);
  });
});
