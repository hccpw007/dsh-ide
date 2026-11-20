/**
 * 工作区行尾的 Git 同步标记。
 *
 * 三个记号与 IDE 分支名后面完全一致：蓝色下箭头（远端有可更新的提交）、绿色上箭头
 * （本地有未推送的提交）与 `*`（工作区有未提交改动）。三者可以同时出现，全为 0 时
 * 不渲染任何内容，行本身保持原样。
 *
 * 数据来自 `git-summary` 的按目录缓存：同一个工作区的多个会话行、以及工作台自己，
 * 共享同一次 `git status` 的结论。
 */
import React, { useEffect, useMemo, useSyncExternalStore } from 'react'

import type { Translate } from '../../../types/plugin'
import { pushIcon, updateIcon } from '../../features/git/icons-vcs'
import { acquireGitSummary, getGitSummary, subscribeGitSummaries } from '../git-summary'

/** 标记组件 props。 */
export interface WorkspaceRowBadgeProps {
  /** 工作区（文件夹）绝对路径。 */
  path: string
  /** 插件翻译函数。 */
  t: Translate
}

/**
 * 渲染工作区行的同步标记。
 * @param props 见 WorkspaceRowBadgeProps
 * @returns 标记；无需显示时为 null
 */
export function WorkspaceRowBadge({ path, t }: WorkspaceRowBadgeProps): React.ReactElement | null {
  // 登记这个目录：最后一个显示它的行卸载时自动停止后台探测
  useEffect(() => acquireGitSummary(path), [path])

  const summary = useSyncExternalStore(
    subscribeGitSummaries,
    () => getGitSummary(path),
    () => getGitSummary(path),
  )

  const text = useMemo(
    () => ({
      pull: (count: number): string => t('git.commitsToPull').replace('{count}', String(count)),
      push: (count: number): string => t('git.commitsToPush').replace('{count}', String(count)),
      pending: t('shell.branchPendingCommit'),
    }),
    [t],
  )

  if (summary === null) return null

  const { ahead, behind, pendingCommit } = summary

  if (ahead === 0 && behind === 0 && !pendingCommit) return null

  return (
    // inline-flex：这个名字元素里还跟着别的插件挂的 `::after` 计数，
    // 用块级 flex 会把标记和它一起挤到下一行。
    // 右侧收 6px：计数用的是全角括号，字形左半边自带一大块空白，容器贴到边缘后
    // 看上去仍隔着一段；压进这块空白，数字才和括号连成一体
    <span className="inline-flex shrink-0 items-center gap-0.5 -mr-1.5 align-middle text-[11px] leading-none">
      {behind > 0 && (
        <span title={text.pull(behind)} className="flex items-center text-[color:var(--ide-ws-pull)]">
          {updateIcon(12, 1.5)}
          {behind}
        </span>
      )}

      {ahead > 0 && (
        <span title={text.push(ahead)} className="flex items-center text-[color:var(--ide-ws-push)]">
          {pushIcon(12, 1.5)}
          {ahead}
        </span>
      )}

      {/* 待提交沿用分支名后面那枚 `*`：侧边栏一行放不下更多字符，同一记号含义才一致 */}
      {pendingCommit && (
        <span title={text.pending} className="font-medium text-[color:var(--ide-ws-pending)]">
          *
        </span>
      )}
    </span>
  )
}
