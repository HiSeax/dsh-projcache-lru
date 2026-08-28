# EVIDENCE.md — DSH 投影缓存无限膨胀导致服务器周期性假死

> 本文件是提交给 deepseek-ai/deepseek-harness 的 PR/Issue 配套证据。
> 所有时间戳均为本地时间（UTC+8，2026-08-28 深夜至 08-29 凌晨）。
> 采集自用户实机（Windows 11，DSH 0.1.1-rc.2，WinGet 安装）。

## 1. 症状

DSH Web 服务周期性假死 30~120 秒：HTTP 健康检查超时、浏览器/SSH 隧道探针同时
失败、在途工具调用全部被中断（"tool call was interrupted… outcome is unknown"），
随后被 watchdog 判定为死亡并强制重启。一晚累计 **8 次**。

## 2. 屠杀时间线（watchdog.log，见 evidence/watchdog-events.txt）

| # | 触发时间 | 探针失败窗口 |
|---|---|---|
| 1 | 00:37:24 | 00:37:11 / 00:37:24 |
| 2 | 00:38:47 | 00:38:34 / 00:38:47 |
| 3 | 00:41:27 | 00:41:14 / 00:41:27 |
| 4 | 00:49:19 | 00:49:06 / 00:49:19 |
| 5 | 00:58:20 | 00:58:07 / 00:58:20 |
| 6 | 01:07:43 | 01:07:30 / 01:07:43 |
| 7 | 01:13:10 | 01:11:50 / 01:12:30 / 01:13:10 |
| 8 | 01:36:47 | 01:36:0x 起（用户同期实测 echo ok 亦被中断） |

（第 7 次之后 watchdog 参数已调宽至 30s/10s/3 次，第 7 次探针窗口跨越
01:11:50→01:13:10，证明服务器连续 ~80 秒无响应，是真实假死而非抖动。）

## 3. 与回合结束时间戳的相关性（决定性证据）

同机运行的 `C:\Projects\Quant` 会话（session-bdb30e73，日志 6.4MB）的事件
时间戳与屠杀时间一一对应——**每次屠杀都发生在该会话回合结束（turn/end）之后
约 25~112 秒**：

| 回合结束（session.jsonl.zstd） | 屠杀 | 间隔 |
|---|---|---|
| turn 34 end 00:36:59 | 00:37:24 | 25s |
| turn 35 end 00:38:18 | 00:38:47 | 29s |
| turn 36 end 00:41:07 | 00:41:27 | 20s |
| turn 37 end 00:48:57 | 00:49:19 | 22s |
| **turn 38 end 00:57:56** | 00:58:20 | 24s |
| turn 39 end 01:07:18 | 01:07:43 | 25s |
| turn 40 end 01:11:18 | 01:13:10 | 112s |
| turn 41 end 01:35:11 | 01:36:47 | 96s |

（精确时间戳来自 session.jsonl.zstd 事件时间，完整清单见
evidence/quant-turn-events.txt。第 7/8 次间隔显著拉长与 watchdog 参数调宽一致。）
另有第 9 次假死（01:55:04~01:56:28，turn 42 进行中）被忙碌守卫拦下，见 §5。

**关键物证**：`storages/` 目录发现残留的原子重写临时文件
`.4338d4e4-c7d8-485e-a5ef-d4cf740287bb.tmp`，大小 **63.53MB**，mtime
**00:57:56** ——与 turn 38 的回合结束时间戳**分秒不差**。即：回合结束触发的
投影缓存检查点落盘正在重写 63.5MB 的缓存文件时，服务器事件循环被阻塞，随后
被 watchdog 击杀，临时文件未被清理。

旁证：SSH 反向隧道（relay）对 `127.0.0.1:3080` 的探针在相同时间点同步失败
（evidence/relay-probes.txt），排除本地网络因素，锁定服务器进程本身。

## 4. 根因（源码级）

### 4.1 存储后端：每次写原语 = 全量重写

`@deepseek-ai/dsh-storage-json/lib/index.js`（0.1.1-rc.2 安装产物）：

- `serialize()`（L68-80）：整个 unit 状态一次性 `JSON.stringify(document, null, 2)`
- `writeAtomic()`（L25-41）：临时文件整写 + `fsync` + `rename`
- unit 注释（L117-124）原文：*"every write primitive mutates it and
  republishes the whole file atomically"*
- `publish()`（L219-224）：每个 `putRecord`/`deleteRecord` 都触发一次全量
  `serialize()`（同步 CPU）+ 整文件写盘

### 4.2 投影缓存：无任何规模上限与淘汰机制

`@deepseek-ai/dsh-session-projection-cache/lib/index.js`：

- `Config`（L78-81）只有 `writeEveryEvents` 与 `writeIntervalMs` 两个写节流
  参数——**没有任何记录数/字节数上限**
- `installWritePath()`（L199-218）：监听 `session/event`，`turn/end` 时强制
  落盘（"two mandatory points — `turn/end` and session disposal"）
- 服务暴露 `recordFor/cachedSnapshot/coldSnapshot/write/put`，**无
  delete/prune/evict API**
- 每个会话（含历史子代理）一条记录永久驻留：实测该文件积累 **1,170 个会话
  切片**，膨胀至 **64.6MB**

### 4.3 域层有删除能力但未被缓存服务暴露

`@deepseek-ai/dsh-storage-domain/lib/index.js`：

- `KvTableImpl.delete()`（L253-266）存在且走统一写链，但投影缓存服务未将其
  暴露给任何调用方
- `DomainFacility.get()`（L381-383）明确标注"Diagnostic surface"

### 4.4 结论

单线程 Node 进程在回合结束路径上同步执行 64MB 文档的 `JSON.stringify` +
fsync 整文件重写 → 事件循环阻塞数十秒 → 健康检查/工具调用全部假死 →
watchdog 误杀。缓存越大、子代理越多（无 LRU 淘汰），问题越严重，且每次
重启后投影重建会再次加速膨胀。

## 5. 修复验证

1. 手工重置缓存（备份 64.6MB 旧文件后删除）：服务器立即恢复毫秒级响应，
   屠杀链停止（15 分钟连续探针 1.3ms，零失败）。
2. watchdog 忙碌守卫实测拦截：01:55:04~01:56:28 服务器再次假死约 2 分钟
   （探针连续超时），守卫测得 CPU 82% 判定"在干活没死"而延迟恢复——第 9 次
   假死**零误杀**，回合正常完成（turn/end 01:57:33）。
3. 外部补丁插件 `@dsh-external/dsh-projcache-lru`（本仓库）：
   - 每 60s 扫描域表，估算/实测体积，软目标 8MB / 硬顶 10MB
   - 淘汰顺序：孤儿 → 子代理（delegationDepth>0 / parentSession）→ 最老普通
     会话；保留最新 N 条；活会话豁免
   - 通过 `storageDomain.get('session_projcache')` 诊断接口逐条 `delete`
   - 小批量限速（8 条/轮，超硬顶 20 条），避免删除本身引发重写风暴
   - 上线后缓存稳定在 ~6MB，自证日志每轮记录（evidence/plugin-log.txt）
   另注：02:07:21 的 turn/end 与 64.6MB 旧缓存备份文件 mtime 完全一致——
   清理者正是在回合结束的阻塞窗口执行备份，再次印证该路径的耗时。

## 6. 建议的上游修复方向（PR 范围）

1. **最小修复**：给 `dsh-session-projection-cache` 增加规模上限配置
   （如 `maxRecords` / `maxBytes`），超限时按 LRU（优先 deleg 深度 >0 的
   子代理会话）淘汰最老记录，复用域表已有 `delete()`。
2. **后端批删**：`dsh-storage-json` 支持一次调用删除多键、只重写一次
   （避免逐删 N 次全量重写）。
3. **公开 prune API**：在缓存服务上暴露 `prune(predicate)` 供维护工具调用。
4. 可选：`serialize()` 移出同步路径（worker/异步 chunk），或后端换用追加式
   日志存储。

## 7. 复现条件

- 长时间高频使用 + 大量子代理会话（本项目重度使用多角色联合审核，一晚派生
  数百子代理）
- 会话文件较大（>3MB 压缩）时回合结束检查点记录体积显著增长
- Windows 单机 + 默认 json 后端（`session_projcache.json`）

## 附：证据文件清单

- `evidence/watchdog-events.txt` — watchdog 探针/屠杀全记录
- `evidence/relay-probes.txt` — SSH 隧道探针记录（与屠杀同步失败）
- `evidence/plugin-log.txt` — 修复插件的自证日志（扫描/淘汰/豁免行为）
