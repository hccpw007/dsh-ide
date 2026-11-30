/**
 * 「打开推送对话框」的请求队列。
 *
 * 发起方是 Git 面板的分支菜单与 Tracked Branch 子菜单，落点是渲染 Push Commits
 * 对话框的承载面（顶部工具栏的 Git 动作组）。两端分属 Git 面板与外壳，因此用模块级
 * 单例交接意图：没有接收方时先把请求记下来，挂载时取走——与 conflicts-request、
 * log-focus 同一模式，避免为一次开窗再复制一份对话框实例。
 */

/** 接收方没挂载时暂存的请求；false 表示没有待办。 */
let pending = false

/** 已挂载的接收方，按挂载顺序排列；同一请求只交给最后挂载的那个。 */
const listeners: Array<() => void> = []

/**
 * 请求打开推送对话框。
 *
 * 当场交给最后挂载的接收方，队列里不留残留，否则下次重新挂载会再弹一次。
 */
export function requestPushDialog(): void {
  const target = listeners[listeners.length - 1]

  if (target !== undefined) {
    target()

    return
  }

  pending = true
}

/**
 * 取走待打开的请求；对话框承载面挂载时先取一次，避免漏掉挂载之前发出的请求。
 * @returns 是否有待打开的请求
 */
export function takePushDialogRequest(): boolean {
  const request = pending
  pending = false

  return request
}

/**
 * 订阅推送对话框请求。
 * @param listener 接收方
 * @returns 取消订阅
 */
export function subscribePushDialog(listener: () => void): () => void {
  listeners.push(listener)

  return () => {
    const index = listeners.indexOf(listener)

    if (index >= 0) listeners.splice(index, 1)
  }
}
