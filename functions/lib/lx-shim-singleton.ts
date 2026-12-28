/**
 * LX 垫片单例（workerd 适配，FIX2-PLAN P1）。
 *
 * 预览实测（2026-12-26）：workerd/Pages Functions 禁止代码生成，new Function 沙箱
 * 抛 "EvalError: Code generation from strings disallowed for this context"，源脚本
 * 无法执行（假说 B 根因）。改为构建期静态打包源脚本 + 模块顶层执行：
 *   1. 本模块顶层创建单例垫片并注入 globalThis.lx；
 *   2. 随后 import 的源脚本（lx-source-module.ts）在顶层执行时读到垫片 API，
 *      注册 request handler 并 send('inited')（ESM import 按声明顺序执行保证顺序）。
 *
 * 隔离性变化（如实记录）：旧 new Function 沙箱里脚本只见 { lx }，模块化执行后脚本
 * 与宿主共享同一 isolate 全局（可触达 fetch 等）。源脚本为仓库内固定版本、构建期审查，
 * 网络行为仍以 lx.request 为主（垫片可审计）。
 *
 * ALLINONE 方案（2026-12-28）起，pdone allinone 源经 lx-shim-pdone-singleton.ts
 * 复用本实例（module exports 标记识别），两个固定版本源共存互斥，回滚靠 wrapper
 * 按 LX_SOURCES key 切换，不需要删除或覆盖任何一方。
 */
import { createLxShim, type LxShim } from "./lx-shim";
import { JIARU_SOURCE_KEY } from "./lx-source-keys";

export const lxSourceShim: LxShim = createLxShim(fetch.bind(globalThis), {
  // 模块初始化期（configure 之前）源脚本会发出两次预热请求（lerd init.conf、星海令牌），
  // 钳制到 BACKEND_TIMEOUT_MS 同值，避免无界预热；真正的每请求钳制由 loadLxSource 配置。
  maxRequestTimeoutMs: 1200,
  log: (message: string, ...rest: unknown[]) => console.log(message, ...rest),
});

// 模块顶层注入：源脚本顶层 `globalThis['lx']` 读取发生在此之后（import 顺序保证）
const jiaru1Api = lxSourceShim.api;
(globalThis as { lx?: unknown }).lx = jiaru1Api;
lxSourceShim.activeSourceKey = JIARU_SOURCE_KEY;
export { jiaru1Api };
