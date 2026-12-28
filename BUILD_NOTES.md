# BUILD_NOTES：pdone allinone 换源（NOGD/ALLINONE 方案，2026-12-28）

固定版本落雪源的来源、审计与适配记录。执行方案见 `/data/home/solara-allinone/PLAN.md`。

## 1. 固定源文件与来源

| 项 | 值 |
| --- | --- |
| 仓库内文件 | `functions/lib/lx-source-pdone-allinone-v1.0.0-20261228.js` |
| 来源 URL | `https://raw.githubusercontent.com/pdone/lx-music-source/d078706ccc26956d9141044c6e5195ba8e833958/allinone/1.0.0.js` |
| 上游版本 | allinone v1.0.0（上游脚本头 `@version 1.0.0`） |
| 上游 commit | `d078706ccc26956d9141044c6e5195ba8e833958` |
| 获取日期 | 2026-12-28 |
| 上游原始 SHA-256 | `6a967cc7cdccf99c3b9f398a9926ac8fe0a484664c2cbca45918a550a3aa56cc` |
| 上游原始字节数 | 55,581 |
| 仓库文件 SHA-256 | `2f76d385d5ba6e6d72c18231a9f2e7d99aea0d3af0af8794460f4e54545f8dfb` |
| 仓库文件字节数 | 56,447（= 上游 55,581 + 11 行来源/审计头注释 866 字节） |

- 上游原始下载三次独立验证（分支 URL、latest.js、固定 commit URL）哈希一致，均为
  `6a967cc7…56cc`。仓库文件剥去 11 行头部注释后逐字节还原上游（`tail -c 55581` 哈希一致）。
- 头部注释记录来源/commit/SHA-256/字节数与审计结论；脚本本体未做任何改写。
- 嵌入：`scripts/embed-lx-source.mjs` 将本文件与其余固定源一并生成字符串常量到
  `functions/lib/lx-source-embed.ts`，构建一致性测试逐字节比对（含 SHA-256 断言）。
- 旧源 `lx-source-jiaru1-yinyueyuan-v1.0.5-20261214.js`（SHA-256
  `0f3e6d35cc7b73e21d87ce0657335e7d097b3464dfe18774e8d124c3f0be1abf`，128,693 字节）保留，
  作为回滚入口（`LX_SOURCE=jiaru1_yinyueyuan`）。

## 2. 静态安全审计（PLAN 2.2）

审计对象：可读化副本（`/tmp/allinone-src`，由固定文件还原的分模块源码）+ 仓库固定文件本体。
工具：全文人工阅读 + `grep` 字面量/正则扫描（命令见下）。审计人：模型执行者（glm-5.3-flash），
2026-12-28。

```bash
# 固定文件禁词扫描（均为 0 命中；gdstudio/juhe 两处命中为仓库头部审计注释自身，exec( 命中为 regex.exec）
grep -c "eval(\|new Function\|require(\|import(\|child_process\|process\.\|WebSocket\|XMLHttpRequest\|document\.\|window\.\|localStorage\|WebAssembly\|Function(\|spawn(\|shutdown\|poweroff\|reboot" lx-source-pdone-allinone-v1.0.0-20261228.js
```

逐项结论：

- **进程与关机**：无 `child_process`/`process`/`exec`/`spawn`/`shutdown`/`poweroff`/`reboot`
  引用；脚本为纯浏览器/worker 语义。
- **动态执行**：无 `eval`、`new Function`、`Function` 构造器、动态 `import()`、
  `WebAssembly`。模块化执行路径（静态 ESM import）与 workerd 约束兼容。
- **远程加载/更新**：`github.com`/`raw.githubusercontent.com` 仅出现在来源注释与
  `@homepage` 元数据，无任何运行时拉取代码或自更新逻辑；`fetch` 全部经 `lx.request`
  （垫片可审计），无 `XMLHttpRequest`/脚本注入。
- **数据外传**：请求仅携带歌曲 ID/音质/平台与固定接口参数（含上游公开共享 key，见下），
  无用户标识、播放历史、搜索词或歌词内容外传；日志仅输出后端 host/状态分类。
- **后端清单与禁用项**：见第 3 节清单。确认无 GDStudio、无 `gdstudio`、无 FishAPI 经 GD
  音乐台取链、无 `juhe` 聚合；源仅声明 musicUrl action，未接管搜索/歌词。
- **资源与行为**：调度器总超时 8000ms、单后端 4500ms、对冲 1500ms、并发 ≤2、失败冷却
  60s，均在垫片钳制（单请求 1200ms、总预算 6500ms）内；无无限循环/递归/超大响应体
  风险；返回 URL 经 `ensureHttpUrl` 归一为 http(s)，可被 Worker 代理策略接受。

上游公开共享凭据（脚本内置常量，公开仓库可复核，非新增凭据）：`CYAPI_KEY`、
`YUAFENG_KEY`、`CARD_KEY`；xinghai 后端 deviceId 为脚本内随机生成。

## 3. 后端域名清单（取链候选，按平台）

wy：`interface3.music.163.com`（官方 eapi，POST form `params=<AES-128-ECB hex>`，key
`e82ckenh8dichen8`）、`music.163.com`（outer 校验/直链 referer 域）。
tx：`cyapi.top`、`api-v2.yuafeng.cn`、`api.vkeys.cn`。
kw：`nmobi.kuwo.cn`/`mobi.kuwo.cn`（手机直连）、`oiapi.net`（搜索辅助）。
kg：`yy.kxwa.top`、`103.79.184.97`（第三方 hash 换链接口）。
mg：`yy.zddyr.top`、`metings.qjqq.cn`。
音频直链落地多为上述接口返回的 CDN 域名（网易侧 `*.music.126.net` 已加入代理 host 规则）。

## 4. shim 适配（PLAN 3.1/5.3）

- `lx.request` 协议核验（src/http.js）：位置参数 `(url, options, callback)`、字符串 body、
  响应以 `resp.statusCode/body/headers` 消费、JSON 由脚本自行 `JSON.parse`、
  `lx.request` 返回值仅 `typeof === 'function'` 时视为中断函数——与既有垫片契约一致。
- 新增同步加密能力（workerd WebCrypto 异步不可用）：`utils.crypto.aesEncrypt(value,
  'aes-128-ecb', key)` 纯 JS AES-128-ECB + PKCS7（FIPS-197 C.1 向量与 Node
  `createCipheriv` 双重校验）；`utils.buffer.bufToString(buf, 'hex')`。
- 多源共存：单例垫片（api 挂非枚举 `__lxShimInstance` 标记互认）+ 按 LX_SOURCES key
  的 sourceRegistry；源脚本顶层执行期间经 `activeSourceKey` 归属登记，执行后恢复
  jiaru1；请求经 `activeSourceKey` 精确路由 handler/inited。

## 5. ID/质量映射（PLAN 3.2，按 src/util.js normalizeMusicInfo 复核）

- wy：songmid（回退 songId/mid/id）；kw：rid（strip `${source}_`/`MUSIC_` 前缀）；
  kg：hash（回退 songmid/id）；mg：copyrightId（回退 songmid/id）；tx：songmid（回退
  strMediaMid/songId）。垫片 musicInfo 填充全部别名字段；albumId 独立读取，不再用
  主 ID 冒充。
- 音质：128→128k、192/320→320k、999→flac（mapQualityToLx 不变）；kw flac 无货时
  allinone 内部自动降探 320k。

## 6. 回滚（PLAN 6）

运行时开关：`LX_SOURCE=jiaru1_yinyueyuan`（切回旧源）或 `LX_SOURCE=disabled` /
`LX_ENABLE=false`（禁用 LX，走网易兜底）。未知 `LX_SOURCE` 值安全禁用（不静默回退）。
代码级回退：revert 本次提交（nogd 分支，无 force push）。
