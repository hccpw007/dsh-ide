/**
 * 后台同步：定时 fetch 远程，并探测工作区是否被外部改动。
 *
 * IDE 内部的操作都会主动广播刷新，但终端里的 git 命令、其它工具改文件、
 * 同事刚推上来的提交，插件原本完全不知道——界面会一直停在旧数据上。
 * 这里用一个低频定时器补上这块：按设置里的间隔 fetch 远端，再用 `git status`
 * 的指纹判断工作区是否变过，只有变了才广播，避免白白刷一遍界面。
 *
 * 失败按倍数退避（最多 8 倍间隔）：断网、仓库被删或没有远端时不会每个周期都重试。
 *
 * 空闲时不该有成本：关掉自动 fetch、工作区不是仓库时，status 探测降到五分钟一次；
 * 连续失败同样退避。页面不可见时整轮跳过。
 */
import { notifyGitActivity } from '../../common/git-activity'
import { fetchAll, readStatus, type GitStatus } from '../features/git/api'

import type { IdeServices } from './contract'

/** 检查周期（毫秒）：真正要不要做事由下面的节奏判断，这里只决定「多久看一眼」。 */
const TICK_MS = 15_000

/** 关掉自动 fetch 或确认不是仓库时，status 探测的最小间隔。 */
const IDLE_STATUS_INTERVAL_MS = 5 * 60_000

/** 失败退避的最大倍数。 */
const MAX_BACKOFF = 8

/** 同时挂载的工作台总线；始终只有一个定时器，全部卸载后才停。 */
const activeServices = new Set<IdeServices>()
/** 当前使用的总线；工作台重建时换成新实例，旧实例卸载后要能自动改指还活着的那一个。 */
let servicesRef: IdeServices | null = null
/** 定时器句柄。 */
let timer: number | null = null
/** 上一轮还没跑完：大仓库上读状态可能超过一个周期。 */
let running = false
/** fetch 连续失败次数，用于退避。 */
let failures = 0
/** status 连续失败次数，用于退避。 */
let statusFailures = 0
/** 上次 fetch 的时间戳（毫秒）。 */
let lastFetchAt = 0
/** 上次 status 探测的时间戳（毫秒）。 */
let lastStatusAt = 0
/** 上次观察到的状态指纹：用来判断是否真的变了。 */
let lastSignature = ''
/** 上一轮是否判定为仓库：只在「仓库 → 非仓库」翻转时通知界面，避免每轮重复刷。 */
let wasRepository = true

/**
 * 取仓库状态的指纹。
 *
 * 必须包含上游偏离数量：远端引用变化（同事推了新提交、外部 `git fetch`）不会
 * 改动工作区里的任何一个字节，只看变更列表就发现不了，同步箭头会一直停在旧值。
 * @param status 仓库状态
 * @returns 由分支、HEAD、上游偏离与各类变更拼成的字符串
 */
function signatureOf(status: GitStatus): string {
  const join = (changes: GitStatus['staged']): string =>
    changes.map((change) => `${change.indexStatus}${change.worktreeStatus}:${change.path}`).join(',')

  const upstream = status.upstream

  return [
    status.branch,
    status.headShort,
    // 上游名与领先/落后一起参与比较：切上游、远端前进、上游被删都要能触发一次刷新
    upstream === undefined
      ? ''
      : `${upstream.upstream}|${upstream.ahead}|${upstream.behind}|${upstream.gone ? 'gone' : ''}`,
    join(status.staged),
    join(status.unstaged),
    join(status.untracked),
    join(status.conflicted),
  ].join('|')
}

/**
 * 取当前可用的服务总线。
 *
 * 多承载面同时挂载时以最后一次 start 的实例为准；它卸载后 servicesRef 会失效，
 * 这里自动改指仍存活的那一个，后台同步不会因为某个承载面关闭而静默停止。
 * @returns 可用的总线；全部卸载后为 null
 */
function currentServices(): IdeServices | null {
  if (servicesRef !== null && activeServices.has(servicesRef)) return servicesRef

  const next = activeServices.values().next().value ?? null
  servicesRef = next

  return next
}

/**
 * 一轮后台同步：按设置 fetch 远端，再比对状态指纹。
 */
async function tick(): Promise<void> {
  const services = currentServices()
  if (services === null || running) return
  // 页面不可见时不做无用功：切回来后的第一个周期会立刻补上
  if (document.visibilityState !== 'visible') return

  const root = services.root
  if (root === '') return

  running = true

  try {
    const configured = Math.max(settingsInterval(), 0)
    const now = Date.now()

    if (configured > 0 && now - lastFetchAt >= configured * 1000 * Math.min(2 ** failures, MAX_BACKOFF)) {
      lastFetchAt = now

      const fetched = await fetchAll(root)

      if (fetched.ok) {
        failures = 0
        // 远端引用变了：分支树、Log 的远程分支都要重新取
        services.invalidate()
        /*
         * 分支控件（顶部工具栏、对话页）的 ahead/behind 只由引用决定，工作区状态
         * 映射里没有这份数据：只发 invalidate 的话它们收不到「引用变了」，蓝色/绿色
         * 箭头会一直停在 fetch 之前的结论上。这条广播让它们重读一次 refs。
         */
        notifyGitActivity()
      } else {
        failures = Math.min(failures + 1, MAX_BACKOFF)
      }
    }

    // status 探测的节奏：关闭自动 fetch 或确认不是仓库时降到五分钟一次，
    // 连续失败同样退避；否则每个周期一次
    const idle = configured === 0 || !wasRepository
    const intervalMs = idle ? IDLE_STATUS_INTERVAL_MS : TICK_MS
    const backoff = Math.min(2 ** statusFailures, MAX_BACKOFF)

    if (now - lastStatusAt < intervalMs * backoff) return

    lastStatusAt = now

    const status = await readStatus(root)

    if (!status.ok) {
      statusFailures = Math.min(statusFailures + 1, MAX_BACKOFF)

      // 仓库在插件之外被删掉（终端里 rm -rf .git）时状态会变成「不是仓库」：
      // 只在翻转的那一轮刷一次界面，之后低频探测，不重复触发状态请求
      if (status.error.code === 'GIT_NOT_REPOSITORY' && wasRepository) {
        wasRepository = false
        services.refreshGitStatus()
        services.invalidate()
      }

      return
    }

    failures = 0
    statusFailures = 0

    /**
     * 是否刚从「不是仓库」翻回仓库（终端里 git init 或恢复 .git）。
     *
     * 这种情况必须单独刷新：恢复后的工作区指纹和删仓库前往往一模一样，
     * 只比对指纹发现不了，界面会停在「未初始化」状态。
     */
    const recovered = !wasRepository
    wasRepository = true

    const signature = signatureOf(status.value)

    // 第一次只记指纹不广播：此时工作台刚拉过状态，再刷一遍没有意义
    if (recovered || (lastSignature !== '' && signature !== lastSignature)) {
      services.refreshGitStatus()
      services.invalidate()
    }

    lastSignature = signature
  } catch (error) { // 网络层异常不带 ApiResult，留痕后等下个周期
    console.error('[dsh-ide] 后台同步失败:', error)
  } finally {
    running = false
  }
}

/**
 * 读当前设置里的 fetch 间隔（秒）。
 * @returns 间隔秒数；设置不可用时退回 60
 */
function settingsInterval(): number {
  const settings = currentServices()?.settings()

  return settings === undefined ? 60 : settings.autoFetchSeconds
}

/**
 * 启动后台同步。
 *
 * 工作台有多个挂载点（主区、侧栏、对话页弹窗），这里用活跃集合保证全局只有一个
 * 定时器；任何一侧卸载都不影响其余承载面。
 * @param services 工作台服务总线
 * @returns 停止函数
 */
export function startBackgroundSync(services: IdeServices): () => void {
  activeServices.add(services)
  servicesRef = services

  if (timer === null) {
    // 首次启动时把指纹清空：换工作区后状态可能完全不同
    lastSignature = ''
    lastFetchAt = 0
    lastStatusAt = 0
    failures = 0
    statusFailures = 0
    // 以总线当前结论为起点：工作台刚拉过状态，仓库/非仓库的判断不必第一轮再翻一次
    wasRepository = services.gitRepository()
    timer = window.setInterval(() => void tick(), TICK_MS)
    // 立刻跑一轮：打开工作台就能发现远端更新，不必等第一个周期
    void tick()
  }

  return () => {
    activeServices.delete(services)

    if (activeServices.size > 0) {
      // 卸载的是当前实例时改指另一个还活着的承载面
      if (servicesRef === services) servicesRef = null

      return
    }

    if (timer !== null) {
      window.clearInterval(timer)
      timer = null
    }

    servicesRef = null
    lastSignature = ''
    lastStatusAt = 0
    wasRepository = true
  }
}
