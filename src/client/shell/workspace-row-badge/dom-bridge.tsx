/**
 * 工作区（文件夹）行的 Git 同步标记。
 *
 * 侧边栏的每个工作区行显示一个文件夹名（「dsh-ide」这类）。本模块在它的名字后面
 * 追加与分支名后面同款的标记：蓝色下箭头（远端有可更新的提交）、绿色上箭头（本地
 * 有未推送的提交）与 `*`（工作区有未提交改动）。
 *
 * **为什么不用插槽**：宿主的工作区行 `ProjectRow` 只向下传递 `contextMenu.button`
 * 一个 factory 位（用于右键菜单按钮），没有给插件预留内容位；`sidebar.workspaces`
 * 的其余子插槽都属于会话行或目录选择流程。因此这里挂在宿主显式提供的稳定锚点上：
 * 行元素带 `data-row-key="workspace:<id>"`（拖拽排序也靠它），本模块按这个属性找行、
 * 在名字容器后面插入自己的节点。宿主改版若去掉该属性，这里会安静地不显示，不会报错。
 *
 * 数据与刷新沿用 `git-summary`：同一目录只读一次，写操作与自动 fetch 走同一条广播。
 */
import React from 'react'
import { createRoot, type Root } from 'react-dom/client'

import type { PluginContext, Translate } from '../../../types/plugin'

import { WorkspaceRowBadge } from './WorkspaceRowBadge'

/** 宿主工作区行的锚点属性前缀；值是 workspaceId。 */
const ROW_SELECTOR = '[data-row-key^="workspace:"]'
/** 本模块插入的节点标记，用来跳过已处理的行。 */
const BADGE_ATTRIBUTE = 'data-dsh-ide-workspace-badge'
/** 名字容器：宿主用 CSS Modules，类名带构建期哈希，只能按原名后缀匹配。 */
const TEXT_SELECTOR = '[class*="projectText"]'
/** 名字文本本身；标记要接在它后面，才是紧跟文件夹名而不是贴到行右端。 */
const TITLE_SELECTOR = '[class*="title"]'

/** 每行挂着一个独立的 React 根；卸载时逐个释放。 */
const roots = new Map<Element, Root>()

/**
 * 取工作区路径。
 *
 * 宿主把工作区列表放在 `workspaces` 服务的 store 里，行上的 workspaceId 与之一一对应。
 * @param ctx 插件上下文
 * @param workspaceId 工作区 id
 * @returns 绝对路径；查不到时为空串
 */
function readWorkspacePath(ctx: PluginContext, workspaceId: string): string {
  if (workspaceId === '') return ''

  try {
    const workspaces = ctx.get?.('workspaces') as
      | { list?: { getSnapshot?(): unknown } }
      | undefined
    const snapshot = workspaces?.list?.getSnapshot?.()

    if (typeof snapshot !== 'object' || snapshot === null) return ''

    const items = (snapshot as { items?: unknown }).items

    if (!Array.isArray(items)) return ''

    const match = items.find(
      (item) => typeof item === 'object' && item !== null && (item as { workspaceId?: unknown }).workspaceId === workspaceId,
    )
    const path = (match as { path?: unknown } | undefined)?.path

    return typeof path === 'string' ? path : ''
  } catch (error) { // 读取失败按「无路径」处理，不显示标记即可
    console.error('[dsh-ide] 读取工作区路径失败:', workspaceId, error)

    return ''
  }
}

/**
 * 给一行工作区挂上标记；已经挂过的行直接跳过。
 * @param ctx 插件上下文
 * @param row 行元素
 */
function mountRow(ctx: PluginContext, row: Element, t: Translate): void {
  if (row.querySelector(`[${BADGE_ATTRIBUTE}]`) !== null) return

  const workspaceId = row.getAttribute('data-row-key')?.slice('workspace:'.length) ?? ''

  if (workspaceId === '') return

  const path = readWorkspacePath(ctx, workspaceId)

  if (path === '') return

  /*
   * 标记放进名字元素**内部**末尾，而不是元素后面。
   *
   * 侧边栏那个「（1）」是别的插件挂在名字元素上的 `::after`（类名带
   * `aio-workspace-count`，计数在 data 属性里），伪元素永远渲染在元素内部最后。
   * 标记只有作为名字元素的子节点，才会排在它前面：`dsh-ide ↗2 （1）`；
   * 放在元素后面只会跑到数字右边，还会被名字的 `flex: 1` 一路推到行尾。
   *
   * 名字本身带 `white-space: nowrap` 与 `text-overflow: ellipsis`，标记作为行内
   * 元素跟着文本走，名字过长时仍按原有的省略号截断，不会撑破侧边栏。
   */
  const title = row.querySelector(TITLE_SELECTOR) ?? row.querySelector(TEXT_SELECTOR)

  if (title === null) return

  const host = document.createElement('span')
  host.setAttribute(BADGE_ATTRIBUTE, '')

  title.insertAdjacentElement('beforeend', host)

  const root = createRoot(host)

  root.render(<WorkspaceRowBadge path={path} t={t} />)
  roots.set(host, root)
}

/**
 * 清掉已经随宿主重渲染消失的标记，并对新出现的行补齐。
 * @param ctx 插件上下文
 */
function reconcile(ctx: PluginContext, t: Translate): void {
  // 宿主移除行时根还留着：先回收，避免 React 根泄漏
  for (const [host, root] of [...roots]) {
    if (host.isConnected) continue

    root.unmount()
    roots.delete(host)
  }

  for (const row of document.querySelectorAll(ROW_SELECTOR)) mountRow(ctx, row, t)
}

/**
 * 启动工作区行的标记注入。
 *
 * 侧边栏会随分组方式、折叠、搜索重建整棵子树，因此用 MutationObserver 增量补齐，
 * 而不是只在启动时扫一遍。
 * @param ctx 插件上下文
 * @returns 停止注入并清理已挂节点
 */
export function startWorkspaceRowBadge(ctx: PluginContext, t: Translate): () => void {
  reconcile(ctx, t)

  /*
   * 宿主重渲染很频繁（消息流式输出时每帧都有变动），而 Workbench/侧边栏的行几乎
   * 不变。这里把一轮里的多次变动合并到下一帧，避免每来一个 mutation 就把整棵树
   * 扫一遍。
   */
  let scheduled = false

  const schedule = (): void => {
    if (scheduled) return

    scheduled = true
    window.requestAnimationFrame(() => {
      scheduled = false
      reconcile(ctx, t)
    })
  }

  const observer = new MutationObserver(schedule)

  observer.observe(document.body, { childList: true, subtree: true })

  return () => {
    observer.disconnect()

    for (const [, root] of roots) root.unmount()

    roots.clear()
  }
}
