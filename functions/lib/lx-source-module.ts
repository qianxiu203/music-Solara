/**
 * LX 源脚本模块化加载入口（FIX2-PLAN P1，替代 new Function 沙箱执行）。
 *
 * 依赖顺序（ESM 深度优先、按 import 声明顺序执行）：
 *   1. lx-shim-singleton 顶层执行 → 创建单例垫片并注入 globalThis.lx；
 *   2. 源脚本顶层执行 → globalThis['lx'] 取到垫片 API，注册 request handler
 *      并 send('inited', { status: true, sources })。
 *
 * 约束：源脚本文件以固定版本随仓库发布，除 2026-12-28 按 NOGD 方案移除
 * gd（GDStudio）后端与 fishApi（FishApi，经 GD 音乐台域名取链）后端外不改其余内容；升级版本时下载新文件
 * （带版本号命名）→ 审查 → 在此登记 import → 更新 lx-source-wrapper.ts 的 LX_SOURCES。
 */
import "./lx-shim-singleton";
import "./lx-source-jiaru1-yinyueyuan-v1.0.5-20261214.js";

export { lxSourceShim } from "./lx-shim-singleton";
