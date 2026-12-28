/**
 * pdone allinone 源脚本模块化加载入口（ALLINONE 方案 5.3）。
 *
 * 执行时序（ESM import 声明按序深度优先执行，全部先于本模块体语句）：
 *   1. "./lx-shim-singleton" 顶层执行 → 创建/复用单例垫片注入 globalThis.lx，
 *      活动归属 jiaru1（与既有行为一致）；
 *   2. "./lx-shim-pdone-singleton" 顶层执行 → 同一垫片的活动归属切到 pdone_allinone；
 *   3. "./lx-source-pdone-allinone-v1.0.0-20261228.js" 顶层执行 → 源脚本读
 *      globalThis['lx']，其 on('request')/send('inited') 登记（归属 pdone_allinone）；
 *   4. 本模块体语句（所有 import 之后）→ 活动归属恢复 jiaru1。
 *
 * 约束：归属切换/恢复必须落在上述时序点上。ESM import 声明会整体提升，模块体语句
 * 只能在全部源脚本之后执行，因此「切换」由 pdone-singleton 模块体负责（恰在源脚本
 * 之前）、「恢复」由本模块体负责（恰在源脚本之后），二者分处两个模块。
 *
 * pdone 的 handler/inited 已登记到共享实例 sourceRegistry['pdone_allinone']，
 * wrapper 的 loadLxSource 按 sourceKey 精确激活（回滚语义见 lx-source-wrapper.ts）。
 * 源脚本以固定版本随仓库发布（上游 pdone/lx-music-source allinone v1.0.0，
 * commit d078706ccc26956d9141044c6e5195ba8e833958，SHA-256 见 BUILD_NOTES.md），
 * 明文可读、未经混淆，不做任何改写。
 */
import "./lx-shim-singleton";
import { pdoneSourceShim } from "./lx-shim-pdone-singleton";
import "./lx-source-pdone-allinone-v1.0.0-20261228.js";
import { JIARU_SOURCE_KEY } from "./lx-source-keys";

// 源脚本顶层执行（上面的 import）期间归属 pdone；此处恢复默认活动归属 jiaru1
pdoneSourceShim.activeSourceKey = JIARU_SOURCE_KEY;

export { pdoneSourceShim } from "./lx-shim-pdone-singleton";
export { JIARU_SOURCE_KEY, PDONE_SOURCE_KEY } from "./lx-source-keys";
