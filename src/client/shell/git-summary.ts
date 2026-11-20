/**
 * 按工作区根的 Git 摘要：侧边栏等「概览型」位置显示同步标记的唯一数据源。
 *
 * 侧边栏的每个会话行都要显示它所在目录的未推送 / 可更新 / 待提交状态，但同一个
 * 目录往往对应十几个会话。若每行各读一次 `git status`，滚动一屏就是十几次 git
 * 进程；这里按 root 做一份缓存，同目录的所有行共享同一份结论、同一次读取。
 *
 * 刷新时机与工作台一致，接的是同一条链路：
 * - 任何 Git 写操作与手工 fetch：`git-activity` 广播后整批重读；
 * - 外部改动（终端里的 git 命令）：登记到后台同步，由它按工作区根定时探测；
 * - 首次显示某目录：立刻读一次，不等定时器。
 *
 * 「概览型」订阅者登记时关闭 fetch：为了看一眼箭头就让列出的每个目录都定时抓
 * 远端，代价远超收益；真正的 fetch 由打开的工作台或编辑器里的分支控件负责。
 */
import { subscribeGitActivity } from '../../common/git-activity'
import { readStatus } from '../features/git/api'

import { attachWorkspaceSync } from './background-sync'

/** 一个工作区的 Git 摘要：侧边栏行需要的全部字段。 */
export interface GitSummary {
  /** 当前分支名；游离 HEAD 时为 `HEAD`。 */
  branch: string
  /** 领先上游的提交数（未推送）。 */
  ahead: number
  /** 落后上游的提交数（可更新）。 */
  behind: number
  /** 工作区是否存在待提交的改动。 */
  pendingCommit: boolean
}

/** 工作区根 → 摘要；null 表示读取在途或失败（两种都按「暂无标记」显示）。 */
const summaries = new Map<string, GitSummary | null>()
/** 正在读取的工作区根：同一目录的并发请求合并成一次。 */
const inflight = new Set<string>()
/** 工作区根 → 引用计数；计数归零时撤销后台同步登记。 */
const refCounts = new Map<string, number>()
/** 工作区根 → 撤销后台同步的函数。 */
const detachers = new Map<string, () => void>()
/** 摘要变化订阅者。 */
const listeners = new Set<() => void>()
/** 正在读取的请求数；侧边栏首屏可能列出十几个目录，限流避免一次铺开一串 git 进程。 */
let activeLoads = 0
/** 等待读取的工作区根；限流后按先来后到补上。 */
const queue: string[] = []

/** 同时允许的读取数。 */
const MAX_CONCURRENT_LOADS = 3

/** 通知所有订阅者摘要可能变了。 */
function emit(): void {
  for (const listener of listeners) listener()
}

/**
 * 读取一个工作区的摘要并写入缓存；并发数超限时排队。
 * @param root 工作区根
 */
async function load(root: string): Promise<void> {
  if (inflight.has(root) || queue.includes(root)) return

  if (activeLoads >= MAX_CONCURRENT_LOADS) {
    queue.push(root)

    return
  }

  inflight.add(root)
  activeLoads += 1

  try {
    const result = await readStatus(root)

    summaries.set(
      root,
      result.ok
        ? {
            branch: result.value.branch,
            ahead: result.value.upstream?.ahead ?? 0,
            behind: result.value.upstream?.behind ?? 0,
            // 四组变更任一非空即为有待提交改动，与分支名后的 `*` 同一判据
            pendingCommit:
              result.value.staged.length +
                result.value.unstaged.length +
                result.value.untracked.length +
                result.value.conflicted.length >
              0,
          }
        : null,
    )

    emit()
  } catch (error) { // 网络层异常不带 ApiResult：留痕并保持上一次的显示
    console.error('[dsh-ide] 读取工作区摘要失败:', root, error)
  } finally {
    inflight.delete(root)
    activeLoads -= 1

    const next = queue.shift()

    if (next !== undefined) void load(next)
  }
}

/**
 * 重读所有正在被界面显示的仓库。
 *
 * 两层过滤：
 * - 只遍历有引用的目录，不遍历读过的全部——侧边栏滚过很多项目后缓存会攒下十几条，
 *   每次写操作都把它们全重读一遍，代价与界面上真正可见的内容无关；
 * - 跳过已知不是仓库的（摘要为 null）：侧边栏里还有纯分组节点（`ai`、`self` 这类
 *   没有 .git 的上级目录），每次都去问一遍会稳定打出一串 `GIT_NOT_REPOSITORY`。
 *   这类目录后来被 `git init` 的情况由后台探测发现。
 */
function reloadAll(): void {
  for (const [root, summary] of summaries) {
    if (summary === null || !refCounts.has(root)) continue

    void load(root)
  }
}

// 写操作与自动 fetch 都走这条广播；模块级的失效只需挂一次
subscribeGitActivity(reloadAll)

/**
 * 取一个工作区的摘要快照。
 * @param root 工作区根；空串直接返回 null
 * @returns 摘要；未读过或读取失败时为 null
 */
export function getGitSummary(root: string): GitSummary | null {
  if (root === '') return null

  // 未命中时先占位并异步读取，本次渲染按「暂无标记」处理，读完广播触发重渲染
  if (!summaries.has(root)) {
    summaries.set(root, null)
    void load(root)
  }

  return summaries.get(root) ?? null
}

/**
 * 订阅摘要变化。
 * @param listener 收到后重读快照
 * @returns 取消订阅
 */
export function subscribeGitSummaries(listener: () => void): () => void {
  listeners.add(listener)

  return () => {
    listeners.delete(listener)
  }
}

/**
 * 声明「有一条界面正在显示这个目录的状态」，并在最后一个使用者离开时停止探测。
 * @param root 工作区根
 * @returns 释放函数
 */
export function acquireGitSummary(root: string): () => void {
  if (root === '') return () => undefined

  const next = (refCounts.get(root) ?? 0) + 1
  refCounts.set(root, next)

  if (next === 1) {
    void load(root)

    detachers.set(
      root,
      attachWorkspaceSync(root, {
        // 概览只看状态，不替用户抓远端；引用由工作台的自动 fetch 负责
        fetch: false,
        // 没有工作台打开的工作区也要按常规节奏探测，否则标记会长时间停在旧值
        probe: true,
        autoFetchSeconds: () => 0,
        onChanged: () => void load(root),
      }),
    )
  }

  return () => {
    const current = (refCounts.get(root) ?? 1) - 1

    if (current > 0) {
      refCounts.set(root, current)

      return
    }

    refCounts.delete(root)
    detachers.get(root)?.()
    detachers.delete(root)
  }
}
