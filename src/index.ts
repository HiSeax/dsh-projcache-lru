/**
 * @dsh-external/dsh-projcache-lru — session_projcache 投影缓存 LRU 淘汰插件。
 *
 * 背景：session_projcache.json 是全部会话投影检查点的全局索引，底层 JSON
 * 存储后端对每次写入都做"全量序列化 + 整文件原子重写"，且无任何淘汰机制。
 * 大量联合审核子代理会话会让该文件滚雪球式膨胀（实测 64MB+），全量重写的
 * 同步 JSON.stringify + fsync 阻塞单线程 event loop，导致健康检查超时、
 * watchdog 屠城、在途工具调用被中断。
 *
 * 策略：
 * 1. 大小硬顶：软目标 8MB、硬顶 10MB，超过即扫。
 * 2. 淘汰顺序：孤儿记录（日志已删）→ 子代理会话（delegationDepth>0 或含
 *    parentSession）→ 最老普通会话；每类保留最新的 keepNewest* 条。
 * 3. 活会话豁免：ctx.sessions.list() 中的会话记录绝不淘汰。
 * 4. 小批量：单轮删除数受限，避免一次性触发数十次全量重写反而卡死服务器；
 *    超过硬顶时放大预算。
 * 5. 只删缓存记录，绝不触碰 sessions 下的原始对话日志。
 */
import type { Context } from 'cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from 'schemastery'
import { existsSync, statSync, appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const name = '@dsh-external/dsh-projcache-lru'
export const inject = ['tools', 'timer']

export interface Config {
  intervalMs: number
  softTargetBytes: number
  hardCapBytes: number
  keepNewestSub: number
  keepNewestMain: number
  maxDeletesPerSweep: number
  maxDeletesOverHard: number
  dryRun: boolean
}

export const Config = z.object({
  intervalMs: z.natural().min(10000).default(60000),
  softTargetBytes: z.natural().default(8 * 1024 * 1024),
  hardCapBytes: z.natural().default(10 * 1024 * 1024),
  keepNewestSub: z.natural().default(50),
  keepNewestMain: z.natural().default(400),
  maxDeletesPerSweep: z.natural().min(1).default(8),
  maxDeletesOverHard: z.natural().min(1).default(20),
  dryRun: z.boolean().default(false),
})

interface CacheRecord {
  identity?: { createdAt?: number; cwd?: string }
  rows?: Record<string, { ver?: number; seq?: number; val?: unknown }>
}
interface HeaderInfo {
  depth: number
  hasParent: boolean
}
interface Entry {
  id: string
  record: CacheRecord
  bytes: number
  recency: number
  live: boolean
  orphan: boolean
  sub: boolean
}

const MB = 1048576
const fmtMB = (b: number) => (b / MB).toFixed(2)

function homeDir(): string {
  return process.env.DSH_HOME || process.env.HOME || process.env.USERPROFILE || 'C:\\Users'
}

function fileLog(msg: string): void {
  try {
    const p = join(homeDir(), '.dsh', 'tmp', 'projcache-lru.log')
    const ts = new Date().toISOString().replace('T', ' ').slice(0, 19)
    let text = ''
    if (existsSync(p)) {
      text = readFileSync(p, 'utf8')
      if (text.length > 256 * 1024) text = text.slice(-160 * 1024)
    }
    text += `[${ts}] ${msg}\n`
    writeFileSync(p, text, 'utf8')
  } catch { /* 日志失败不影响主逻辑 */ }
}

export function apply(ctx: Context, config: Config): void {
  let sweeping = false
  fileLog(`apply() started intervalMs=${config.intervalMs} soft=${config.softTargetBytes} hard=${config.hardCapBytes} keepSub=${config.keepNewestSub} keepMain=${config.keepNewestMain} dryRun=${config.dryRun}`)

  function recordBytes(key: string, record: CacheRecord): number {
    try {
      // 后端 pretty-print（2 空格缩进）约为紧凑串 ×2（实测校准：6.08MB 实际 / 10.09MB 估×3）
      return JSON.stringify(record).length * 2 + key.length * 2 + 60
    } catch {
      return 4096
    }
  }

  function recordRecency(record: CacheRecord): number {
    const rows = record?.rows
    if (rows) {
      let maxSeq = -1
      for (const k of Object.keys(rows)) {
        const s = rows[k]?.seq
        if (typeof s === 'number' && s > maxSeq) maxSeq = s
      }
      if (maxSeq >= 0) return maxSeq
    }
    return record?.identity?.createdAt ?? 0
  }

  async function sweep(trigger: string, budgetOverride?: number): Promise<string> {
    if (sweeping) return '[projcache-lru] 上一轮扫描仍在进行'
    sweeping = true
    try {
      const storageDomain = ctx.get('storageDomain') as any
      const persistence = ctx.get('sessionPersistence') as any
      const sessions = ctx.get('sessions') as any
      if (!storageDomain || !persistence) {
        const msg = '[projcache-lru] 服务未就绪：storageDomain/sessionPersistence 未挂载'
        fileLog(msg)
        return msg
      }
      const domain = typeof storageDomain.get === 'function'
        ? storageDomain.get('session_projcache')
        : undefined
      if (!domain || typeof domain.table !== 'function') {
        const msg = '[projcache-lru] session_projcache 域未打开（投影缓存服务未初始化）'
        fileLog(msg)
        return msg
      }
      const table = domain.table('sessions') as any
      if (!table || typeof table.entries !== 'function') {
        const msg = '[projcache-lru] sessions 表句柄不可用'
        fileLog(msg)
        return msg
      }

      const liveIds = new Set<string>()
      try {
        const live: any[] = sessions?.list?.() ?? []
        for (const s of live) liveIds.add(String(s.id))
      } catch { /* live 集合缺失不致命 */ }

      const headers = new Map<string, HeaderInfo>()
      try {
        const list: any[] = (await persistence.list(undefined)) ?? []
        for (const h of list) {
          headers.set(String(h.id), {
            depth: typeof h.delegationDepth === 'number' ? h.delegationDepth : 0,
            hasParent: h.parentSession !== undefined,
          })
        }
      } catch (e) {
        fileLog(`persistence.list failed: ${String(e)}`)
      }

      const entries: Entry[] = []
      let totalBytes = 0
      for (const [id, record] of table.entries() as Iterable<[string, CacheRecord]>) {
        const bytes = recordBytes(id, record)
        totalBytes += bytes
        const h = headers.get(id)
        const sub = h === undefined ? true : h.depth > 0 || h.hasParent
        entries.push({
          id,
          record,
          bytes,
          recency: recordRecency(record),
          live: liveIds.has(id),
          orphan: h === undefined,
          sub,
        })
      }

      const overHard = totalBytes > config.hardCapBytes
      const budget = budgetOverride ?? (overHard ? config.maxDeletesOverHard : config.maxDeletesPerSweep)

      const candidates: Entry[] = []
      for (const e of entries.filter((e) => e.sub).sort((a, b) => b.recency - a.recency).slice(config.keepNewestSub)) {
        if (!e.live) candidates.push(e)
      }
      for (const e of entries.filter((e) => !e.sub).sort((a, b) => b.recency - a.recency).slice(config.keepNewestMain)) {
        if (!e.live) candidates.push(e)
      }
      const prio = (e: Entry) => (e.orphan ? 0 : e.sub ? 1 : 2)
      candidates.sort((a, b) => prio(a) - prio(b) || a.recency - b.recency)

      const target = config.softTargetBytes
      const evicted: Entry[] = []
      let nowBytes = totalBytes
      for (const e of candidates) {
        if (evicted.length >= budget) break
        if (!overHard && nowBytes <= target) break
        if (!overHard && nowBytes - e.bytes < target * 0.6) break // 接近目标即收手，留缓冲
        if (!config.dryRun) {
          try {
            await table.delete(e.id)
          } catch (err) {
            fileLog(`delete ${e.id} failed: ${String(err)}`)
            continue
          }
        }
        evicted.push(e)
        nowBytes -= e.bytes
      }

      let fileMB = ''
      try {
        const p = join(homeDir(), '.dsh', 'storages', 'session_projcache.json')
        if (existsSync(p)) fileMB = (statSync(p).size / MB).toFixed(2)
      } catch { /* 实际文件大小仅作参考 */ }

      const statLine = [
        `[projcache-lru] ${trigger}${config.dryRun ? ' [dry-run]' : ''}`,
        `记录 ${entries.length}（孤儿 ${entries.filter((e) => e.orphan).length} / 子代理 ${entries.filter((e) => e.sub && !e.orphan).length} / 普通 ${entries.filter((e) => !e.sub).length} / 活会话 ${entries.filter((e) => e.live).length}）`,
        `估算 ${fmtMB(totalBytes)} MB${fileMB ? `，实际文件 ${fileMB} MB` : ''}`,
        `本轮淘汰 ${evicted.length} 条：孤儿 ${evicted.filter((e) => e.orphan).length} / 子代理 ${evicted.filter((e) => e.sub && !e.orphan).length} / 普通 ${evicted.filter((e) => !e.sub).length}`,
        `淘汰后估算 ${fmtMB(nowBytes)} MB（软目标 ${fmtMB(target)} MB / 硬顶 ${fmtMB(config.hardCapBytes)} MB）`,
      ].join('；')
      fileLog(statLine)
      try { ctx.logger?.info?.(statLine) } catch { /* 主日志管道不可用则跳过 */ }
      return statLine
    } finally {
      sweeping = false
    }
  }

  // 手动触发工具
  try {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'projcache_evict',
      description: '手动触发投影缓存 LRU 淘汰：清理孤儿/子代理/老旧会话的缓存记录，把 session_projcache.json 控制在 10MB 以内',
      parameters: {
        aggressive: {
          type: 'boolean',
          description: '忽略单轮删除预算、尽量一次清到目标（默认 false）',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
      },
      async execute(args: { aggressive?: boolean }) {
        const budget = args?.aggressive ? config.maxDeletesOverHard * 5 : undefined
        return sweep(`manual${args?.aggressive ? '(aggressive)' : ''}`, budget)
      },
    })), 'projcache-lru: evict tool')
    fileLog('tool registered: projcache_evict')
  } catch (e) {
    fileLog(`tool register FAILED: ${String(e)} stack=${(e as Error)?.stack?.slice(0, 400)}`)
  }

  // 定时扫描（cordis timer，随 fiber 自动清理）
  try {
    ctx.setInterval(() => { void sweep('timer') }, config.intervalMs)
    fileLog('timer registered')
  } catch (e) {
    fileLog(`setInterval FAILED: ${String(e)}`)
  }

  // 挂载 15 秒后先跑一轮
  try {
    const first = setTimeout(() => { void sweep('mount') }, 15000)
    ctx.effect(() => () => clearTimeout(first))
    fileLog('mount sweep scheduled')
  } catch (e) {
    fileLog(`mount sweep schedule FAILED: ${String(e)}`)
  }
}
