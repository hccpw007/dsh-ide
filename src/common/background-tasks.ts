/**
 * 后台任务进度登记表。
 *
 * Git 的 push / fetch / update / checkout 等命令受网络影响，可能跑十几秒；执行期间
 * 状态栏要在右下角显示一条进度，结束后立即消失。任务来源分散在 api 层与各 feature
 * 的执行流程里，落点是状态栏，因此用模块级单例登记：调用方 `beginTask` 拿到结束
 * 函数，状态栏订阅「当前该显示哪一条」。
 *
 * 同时开始多个任务时只显示最早开始的那一条（例如 Update Project 内部的 fetch 与
 * merge 属于同一个更新流程，用户看到的应是全程不变的 Updating…）。
 *
 * 任务可以带取消动作：状态栏的取消按钮先调用它（git 由宿主终止进程），再把任务
 * 从展示中撤下。没有取消动作的任务（纯等待类）点掉后只是不再占用状态栏。
 */

/** 一条进行中的后台任务。 */
export interface BackgroundTask {
  /** 递增序号，仅用于区分同标签的并发任务。 */
  id: number
  /** 展示文案，如 `Fetching…`。 */
  label: string
  /** 用户点取消时执行；未提供表示不可中断，只能收起进度。 */
  cancel?(): void
}

/** 任务序号，保证每次开始的任务都有独立 id。 */
let sequence = 0

/** 进行中的任务，按开始顺序排列；展示取其中最早的一条。 */
const tasks: BackgroundTask[] = []

/** 用户点掉的任务：仍在进行，只是不再出现在状态栏。 */
const hidden = new Set<number>()

/** 订阅者，状态栏据此重渲染。 */
const listeners = new Set<() => void>()

/** 通知订阅者状态变化。 */
function notify(): void {
  for (const listener of listeners) listener()
}

/**
 * 登记一条后台任务。
 * @param label 展示文案
 * @param cancel 用户点取消时的动作；省略表示不可中断
 * @returns 结束函数；重复调用无副作用
 */
export function beginTask(label: string, cancel?: () => void): () => void {
  sequence += 1
  const id = sequence
  tasks.push({ id, label, ...(cancel === undefined ? {} : { cancel }) })
  notify()

  return () => {
    const index = tasks.findIndex((task) => task.id === id)

    if (index >= 0) tasks.splice(index, 1)

    hidden.delete(id)
    notify()
  }
}

/**
 * 当前应展示的任务：最早开始且未被点掉的那一条。
 * @returns 任务；没有可展示的任务时返回 null
 */
export function visibleTask(): BackgroundTask | null {
  return tasks.find((task) => !hidden.has(task.id)) ?? null
}

/**
 * 收起一条任务的进度；带取消动作时先执行取消。
 *
 * 无论取消是否成功都先把进度撤下：用户点的就是「别再显示它」，命令若已自行结束，
 * 结束函数会照常把任务从列表里移除。
 * @param id 任务 id
 */
export function dismissTask(id: number): void {
  const task = tasks.find((item) => item.id === id)

  task?.cancel?.()
  hidden.add(id)
  notify()
}

/**
 * 订阅任务列表变化。
 * @param listener 状态栏的重新读取回调
 * @returns 取消订阅
 */
export function subscribeTasks(listener: () => void): () => void {
  listeners.add(listener)

  return () => {
    listeners.delete(listener)
  }
}
