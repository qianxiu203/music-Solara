/**
 * pdone allinone 垫片（ALLINONE 方案 5.3/5.4）。
 *
 * 与 jiaru1 旧源（lx-shim-singleton.ts）共用同一垫片实例（isolate 内 globalThis.lx
 * 的 api 对象带 __lxShimInstance 标记，据此互认）：两个固定版本源脚本都以 ESM 顶层
 * 副作用执行、都读取 `globalThis['lx']`，同一实例才能避免双份预热/双份登记。
 * 归属机制：本模块顶层把实例的活动归属切到 pdone_allinone，随后的源脚本 import 在
 * 该归属下执行（on('request')/send('inited') 登记进 sourceRegistry['pdone_allinone']）；
 * 归属恢复由 lx-source-module-pdone.ts 的模块体语句在源脚本执行完成后进行（恢复为
 * jiaru1，与旧单侧行为一致）。wrapper 的 loadLxSource 按 sourceKey 从 sourceRegistry
 * 精确取 handler/inited（回滚语义见 lx-source-wrapper.ts）。
 */
import { createLxShim, LxShim } from "./lx-shim";
import { PDONE_SOURCE_KEY } from "./lx-source-keys";

function resolveSharedShim(): { shim: LxShim; created: boolean } {
  const installedApi = (globalThis as { lx?: { __lxShimInstance?: unknown } }).lx;
  const existing = installedApi?.__lxShimInstance;
  if (existing instanceof LxShim) {
    // jiaru1 垫片先加载：复用其实例，源脚本归属登记切到 pdone key
    existing.activeSourceKey = PDONE_SOURCE_KEY;
    return { shim: existing, created: false };
  }
  const shim = createLxShim(fetch.bind(globalThis), {
    maxRequestTimeoutMs: 1200,
    log: (message: string, ...rest: unknown[]) => console.log(message, ...rest),
  });
  const api = shim.api;
  (globalThis as { lx?: unknown }).lx = api;
  shim.activeSourceKey = PDONE_SOURCE_KEY;
  return { shim, created: true };
}

const resolved = resolveSharedShim();
export const pdoneSourceShim: LxShim = resolved.shim;
/** 本模块加载时是否新创建了垫片实例（false = 复用 jiaru1 已装载的实例） */
export const createdShimInstance: boolean = resolved.created;
