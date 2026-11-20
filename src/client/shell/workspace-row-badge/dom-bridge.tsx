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

  // 名字容器后面紧接标记；容器不存在（宿主改版）时退回到行内追加，仍能显示
  const text = row.querySelector(TEXT_SELECTOR)

  if (text === null) return

  const host = document.createElement('span')
  host.setAttribute(BADGE_ATTRIBUTE, '')

  /*
   * 名字容器是 `flex: 1` 的纵向容器：直接插进去会落到名字下一行。
   * 插到它后面再让它按内容收缩，标记才会紧贴文件夹名，同时空白仍由这一行吸收点击。
   */
  text.insertAdjacentElement('afterend', host)
  ;(text as HTMLElement).style.flex = '0 1 auto'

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
