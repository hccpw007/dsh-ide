/**
 * Git 状态变更广播：跨承载面的唯一通道。
 *
 * 插件里有三类「Git 数据可能变了」的来源，最终都收在这里：
 * - 插件内的写操作与手工 fetch：服务总线的 `refreshGitStatus` 内部会广播，
 *   对话页那些拿不到总线实例的入口直接调用本函数；
 * - 后台同步（定时 fetch / 外部改动探测）：由 `background-sync` 的宿主回调触发；
 * - 页面重新可见：由各显示点自己补读。
 *
 * **新增显示分支名、同步箭头或引用列表的界面时，订阅这一条通道**，不要自己起
 * 定时器也不必知道数据来自哪种操作——写操作、自动 fetch、终端里手工 git fetch
 * 走的是同一条通知。反过来，**新增任何会改动引用或工作区的写入口时，完成后必须
 * 调一次本函数或 `refreshGitStatus`**，否则只有订阅该入口的界面会更新，其余停旧。
 *
 * 一次操作可能连续触发多次（提交后接着推送、回滚多个文件、同一工作区的多个
 * 承载面各发一次），因此广播先立即发一次让界面马上跟上，再在合并窗口结束后
 * 补发一次，保证最终状态也一定被读到。
 */

/** 合并窗口（毫秒）：窗口内的多次触发合并成一次补发。 */
const MERGE_WINDOW_MS = 500

/** 订阅者。 */
const listeners = new Set<() => void>()

/** 补发定时器；null 表示当前没有排队的补发。 */
let timer: number | null = null

/**
 * 通知「Git 状态可能变了」。
 *
 * 立即广播一次，并在合并窗口结束后补发一次：前者保证操作后马上看到新状态，
 * 后者覆盖同一窗口内后续写操作（例如提交后立即推送）的最终结果。
 */
export function notifyGitActivity(): void {
  for (const listener of listeners) listener()

  if (timer !== null) window.clearTimeout(timer)

  timer = window.setTimeout(() => {
    timer = null

    for (const listener of listeners) listener()
  }, MERGE_WINDOW_MS)
}

/**
 * 订阅 Git 状态变更广播。
 * @param listener 收到广播后重读自己的数据
 * @returns 取消订阅
 */
export function subscribeGitActivity(listener: () => void): () => void {
  listeners.add(listener)

  return () => {
    listeners.delete(listener)
  }
}
