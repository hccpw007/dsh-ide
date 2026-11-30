/**
 * 后台同步：定时 fetch 远程，并探测工作区是否被外部改动。
 *
 * IDE 内部的操作都会主动广播刷新，但终端里的 git 命令、其它工具改文件、
 * 同事刚推上来的提交，插件原本完全不知道——界面会一直停在旧数据上。
 * 这里用一个低频定时器补上这块：按设置里的间隔 fetch 远端，再用 `git status`
 * 的指纹判断工作区是否变过，只有变了才通知宿主，避免白白刷一遍界面。
 *
 * **全局只有一个定时器**，按工作区根分桶：工作台（主区、侧栏、对话页弹窗）与
 * 对话输入框的分支控件都通过 `attachWorkspaceSync` 登记自己要关心的工作区。
 * 同一工作区的多个登记方共用一个桶、一次探测、一轮通知，不会因为界面上多开
 * 一个承载面就多出一套轮询；反过来，任何一方新增显示点都只需要登记，不必再
 * 自己写 setInterval——这正是「刷新逻辑只有一处」的保证。
 *
 * 失败按倍数退避（最多 8 倍间隔）：断网、仓库被删或没有远端时不会每个周期都重试。
 *
 * 空闲时不该有成本：关掉自动 fetch、工作区不是仓库时，status 探测降到五分钟一次；
 * 连续失败同样退避。页面不可见时整轮跳过。
 */
import { fetchAll, readStatus, type GitStatus } from '../features/git/api'

/** 检查周期（毫秒）：真正要不要做事由下面的节奏判断，这里只决定「多久看一眼」。 */
const TICK_MS = 15_000

/** 关掉自动 fetch 或确认不是仓库时，status 探测的最小间隔。 */
const IDLE_STATUS_INTERVAL_MS = 5 * 60_000

/**
 * 只有概览型订阅者（侧边栏标记）时的探测间隔。
 *
 * 这类订阅者可能同时列出十几个目录，每个目录都按 15 秒探测会把 git 子进程铺满
 * 整个前台时间片；它们显示的是「有没有同步」这种分钟级信息，一分钟足够。
 * 一旦同一目录上挂了工作台，间隔会自动回到 15 秒——那才是用户在盯着的界面。
 */
const PROBE_INTERVAL_MS = 60_000

/** 失败退避的最大倍数。 */
const MAX_BACKOFF = 8

/**
 * 一个关心某工作区 Git 变化的宿主。
 *
 * 工作台与对话页分支控件的刷新方式不同（前者刷总线，后者只发跨承载面广播），
 * 所以这里不规定怎么刷，只由宿主在 `onChanged` 里自己决定。
 */
export interface WorkspaceSyncHost {
  /** 自动 fetch 间隔（秒）；0 表示不抓远端。 */
  autoFetchSeconds(): number
  /** 引用或工作区状态可能变了；宿主自行决定通知哪些订阅者。 */
  onChanged(): void
  /**
   * 是否允许本宿主触发自动 fetch；默认允许。
   *
   * 侧边栏一类的「概览型」订阅者设 false：它们只关心状态显示，为了看一眼箭头
   * 就让每个列出的目录都定时抓远端，代价远超收益。
   */
  fetch?: boolean
  /**
   * 即使不 fetch 也需要按常规节奏探测状态；默认 false。
   *
   * 概览型订阅者要设 true，否则「没有工作台打开的工作区」会被当成空闲降到五分钟
   * 一次，侧边栏上的标记会长时间停在旧值。
   */
  probe?: boolean
}

/** 一个工作区的探测状态；同一 root 的多个宿主共用一份。 */
interface WorkspaceBucket {
  /** 登记到该工作区的宿主。 */
  readonly hosts: Set<WorkspaceSyncHost>
  /** 工作区根（绝对路径）。 */
  readonly root: string
  /** fetch 连续失败次数，用于退避。 */
  failures: number
  /** status 连续失败次数，用于退避。 */
  statusFailures: number
  /** 上次 fetch 的时间戳（毫秒）。 */
  lastFetchAt: number
  /** 上次 status 探测的时间戳（毫秒）。 */
  lastStatusAt: number
  /** 上次观察到的状态指纹：用来判断是否真的变了。 */
  lastSignature: string
  /** 上一轮是否判定为仓库：只在「仓库 → 非仓库」翻转时通知，避免每轮重复刷。 */
  wasRepository: boolean
}

/** 工作区根 → 探测状态；键是绝对路径，同一工作区只有一个桶。 */
const buckets = new Map<string, WorkspaceBucket>()
/** 定时器句柄；有任意桶存在时保持运行。 */
let timer: number | null = null
/** 上一轮还没跑完：大仓库上读状态可能超过一个周期。 */
let running = false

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
 * 通知一个桶里的全部宿主。
 *
 * 单个宿主抛错不能影响其余宿主：它们属于不同承载面，一处出错不该让别处停止同步。
 * @param bucket 工作区桶
 */
function notifyHosts(bucket: WorkspaceBucket): void {
  for (const host of bucket.hosts) {
    try {
      host.onChanged()
    } catch (error) { // 宿主自身的刷新失败不该中断整轮同步
      console.error('[dsh-ide] 后台同步通知宿主失败:', error)
    }
  }
}

/**
 * 读某个桶的 fetch 间隔（秒）。
 *
 * 只统计允许 fetch 的宿主：概览型宿主固定在 0，若不排除会把真正要抓远端的那一方
 * 的间隔拉低。它们读的是同一份设置，取最大值只是为了避免顺序依赖。
 * @param bucket 工作区桶
 * @returns 间隔秒数；0 表示这个工作区不抓远端
 */
function fetchIntervalOf(bucket: WorkspaceBucket): number {
  let interval = 0

  for (const host of bucket.hosts) {
    if (host.fetch === false) continue

    interval = Math.max(interval, Math.max(host.autoFetchSeconds(), 0))
  }

  return interval
}

/**
 * 桶里是否有宿主要求按常规节奏探测状态。
 * @param bucket 工作区桶
 * @returns 有任一宿主设了 probe 时为 true
 */
function wantsProbe(bucket: WorkspaceBucket): boolean {
  for (const host of bucket.hosts) {
    if (host.probe === true) return true
  }

  return false
}

/**
 * 这个工作区要不要自动 fetch。
 *
 * 桶里任一宿主需要 fetch 就 fetch：工作台通常就挂在同一工作区上，它要的是引用
 * 也有更新；纯概览型的宿主不会把别人的 fetch 关掉。
 * @param bucket 工作区桶
 * @returns 是否需要 fetch
 */
function shouldFetch(bucket: WorkspaceBucket): boolean {
  for (const host of bucket.hosts) {
    if (host.fetch !== false) return true
  }

  return false
}

/**
 * 同步一个工作区：按设置 fetch 远端，再比对状态指纹。
 * @param bucket 待同步的工作区桶
 */
async function syncBucket(bucket: WorkspaceBucket): Promise<void> {
  const now = Date.now()
  const configured = fetchIntervalOf(bucket)
  const fetchAllowed = shouldFetch(bucket)

  if (
    fetchAllowed &&
    configured > 0 &&
    now - bucket.lastFetchAt >= configured * 1000 * Math.min(2 ** bucket.failures, MAX_BACKOFF)
  ) {
    bucket.lastFetchAt = now

    // 定时自动抓取不占用状态栏进度条：那是给用户亲手触发的操作用的
    const fetched = await fetchAll(bucket.root, { quiet: true })

    if (fetched.ok) {
      bucket.failures = 0
      /*
       * 远端引用变了：分支树、Log 的远程分支、两个分支控件上的箭头都要重取。
       * fetch 不改工作区，指纹比对发现不了它，所以这里必须主动通知一次。
       */
      notifyHosts(bucket)
    } else {
      bucket.failures = Math.min(bucket.failures + 1, MAX_BACKOFF)
    }
  }

  /*
   * status 探测的节奏：确认不是仓库时降到五分钟一次；仓库上只要有宿主要求探测
   * 就按常规节奏走（概览型订阅者靠这一条维持标记的时效），否则关闭自动 fetch 的
   * 工作区降到五分钟。连续失败同样退避。
   */
  const probing = wantsProbe(bucket)
  const idle = !bucket.wasRepository || (configured === 0 && !probing)
  // 没有宿主抓远端、但有概览订阅者时用较慢的探测节奏；工作台在场则保持 15 秒
  const intervalMs = idle ? IDLE_STATUS_INTERVAL_MS : configured === 0 && probing ? PROBE_INTERVAL_MS : TICK_MS
  const backoff = Math.min(2 ** bucket.statusFailures, MAX_BACKOFF)

  if (now - bucket.lastStatusAt < intervalMs * backoff) return

  bucket.lastStatusAt = now

  const status = await readStatus(bucket.root)

  if (!status.ok) {
    bucket.statusFailures = Math.min(bucket.statusFailures + 1, MAX_BACKOFF)

    // 仓库在插件之外被删掉（终端里 rm -rf .git）时状态会变成「不是仓库」：
    // 只在翻转的那一轮刷一次界面，之后低频探测，不重复触发状态请求
    if (status.error.code === 'GIT_NOT_REPOSITORY' && bucket.wasRepository) {
      bucket.wasRepository = false
      notifyHosts(bucket)
    }

    return
  }

  bucket.failures = 0
  bucket.statusFailures = 0

  /**
   * 是否刚从「不是仓库」翻回仓库（终端里 git init 或恢复 .git）。
   *
   * 这种情况必须单独刷新：恢复后的工作区指纹和删仓库前往往一模一样，
   * 只比对指纹发现不了，界面会停在「未初始化」状态。
   */
  const recovered = !bucket.wasRepository
  bucket.wasRepository = true

  const signature = signatureOf(status.value)

  // 第一次只记指纹不通知：此时界面刚拉过状态，再刷一遍没有意义
  if (recovered || (bucket.lastSignature !== '' && signature !== bucket.lastSignature)) {
    notifyHosts(bucket)
  }

  bucket.lastSignature = signature
}

/**
 * 一轮后台同步：所有已登记的工作区各跑一遍。
 */
async function tick(): Promise<void> {
  if (running) return
  // 页面不可见时不做无用功：切回来后的第一个周期会立刻补上
  if (document.visibilityState !== 'visible') return

  running = true

  try {
    // 先取快照：同步过程中可能有承载面卸载并删桶
    for (const bucket of [...buckets.values()]) {
      try {
        await syncBucket(bucket)
      } catch (error) { // 单个工作区失败不影响其余工作区
        console.error('[dsh-ide] 后台同步失败:', bucket.root, error)
      }
    }
  } finally {
    running = false
  }
}

/**
 * 登记一个宿主，开始为它的工作区做后台同步。
 *
 * 同一工作区的多个宿主共用一个桶：只探测一次、只通知一轮。这与工作台的多承载面
 * 是同一套语义——界面上多开一个面不会多出一套定时任务。
 * @param root 工作区根（绝对路径）；空串表示未绑定，此时只登记不探测
 * @param host 宿主；onChanged 在引用或状态可能变化时调用
 * @returns 取消登记
 */
export function attachWorkspaceSync(root: string, host: WorkspaceSyncHost): () => void {
  // 未绑定工作区时没有可探测的对象，登记方自己会在绑定时重新登记
  if (root === '') return () => undefined

  let bucket = buckets.get(root)

  if (bucket === undefined) {
    bucket = {
      hosts: new Set<WorkspaceSyncHost>(),
      root,
      failures: 0,
      statusFailures: 0,
      lastFetchAt: 0,
      lastStatusAt: 0,
      lastSignature: '',
      // 以「是仓库」为起点：把非仓库误当成仓库最多多探一次，反过来会拖到五分钟
      wasRepository: true,
    }
    buckets.set(root, bucket)
  }

  const target = bucket

  target.hosts.add(host)

  // 首次登记就立刻跑一轮：打开界面即可发现远端更新，不必等第一个周期
  void tick()

  if (timer === null) timer = window.setInterval(() => void tick(), TICK_MS)

  return () => {
    target.hosts.delete(host)

    // 最后一个宿主卸载时连桶一起删：工作区不再被任何界面关心，指纹留着只会误导下一次登记
    if (target.hosts.size === 0) buckets.delete(target.root)

    if (buckets.size === 0 && timer !== null) {
      window.clearInterval(timer)
      timer = null
    }
  }
}
