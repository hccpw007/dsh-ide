/**
 * 侧边栏会话行的 Git 同步标记。
 *
 * 会话行的标题后面追加与分支名后面同款的三个标记：蓝色下箭头（远端有可更新的
 * 提交）、绿色上箭头（本地有未推送的提交）与 `*`（工作区有未提交改动）。这样不用
 * 打开 IDE 就能看出哪个项目还没同步。
 *
 * 挂宿主提供的 `sidebar.session.row.trailing` 插槽：它是行内（inline）的列表插槽，
 * 渲染在标题与相对时间之后。会话行只给出 sessionId，目录要自己查；同一个目录下的
 * 十几个会话共享 `git-summary` 里的一份缓存，不会每个行各跑一次 git。
 *
 * 目录未绑定（新会话还没发消息）或不是 Git 仓库时不显示任何标记，保持行本身的
 * 简洁——这与 IDE 里「非仓库工作区不显示分支格」是同一套判断。
 */
import React, { useEffect, useMemo, useSyncExternalStore } from 'react'

import type { Translate } from '../../../types/plugin'
import { pushIcon, updateIcon } from '../../features/git/icons-vcs'
import { acquireGitSummary, getGitSummary, subscribeGitSummaries } from '../git-summary'
import { readSessionCwd, subscribeSessions } from '../session-cwd'

/** 侧边栏会话行插槽传入的 props；宿主只保证有 sessionId。 */
export interface SidebarGitBadgeProps {
  /** 本行对应的会话 id。 */
  sessionId?: unknown
  /** 宿主按注册时声明的命名空间绑定的翻译函数。 */
  t?: Translate
}

/**
 * 在会话行尾部渲染同步标记。
 * @param props 见 SidebarGitBadgeProps
 * @returns 标记；无需显示时为 null
 */
export function SidebarGitBadge({ sessionId, t }: SidebarGitBadgeProps): React.ReactElement | null {
  const id = typeof sessionId === 'string' ? sessionId : ''

  /**
   * 会话绑定的工作目录。
   *
   * 会话在首条消息之后才绑定目录，此时必须跟着会话列表一起更新，否则新会话的
   * 标记永远不会出现。
   */
  const cwd = useSyncExternalStore(
    subscribeSessions,
    () => (id === '' ? '' : readSessionCwd(id)),
    () => (id === '' ? '' : readSessionCwd(id)),
  )

  // 登记这个目录：最后一个显示它的行卸载时自动停止后台探测
  useEffect(() => {
    if (cwd === '') return undefined

    return acquireGitSummary(cwd)
  }, [cwd])

  const summary = useSyncExternalStore(
    subscribeGitSummaries,
    () => getGitSummary(cwd),
    () => getGitSummary(cwd),
  )

  /** 文案：没有翻译函数时退回英文，插槽异常不至于让整行报错。 */
  const text = useMemo(
    () => ({
      pull: (count: number): string => t?.('git.commitsToPull').replace('{count}', String(count)) ?? `${count} to pull`,
      push: (count: number): string => t?.('git.commitsToPush').replace('{count}', String(count)) ?? `${count} to push`,
      pending: t?.('shell.branchPendingCommit') ?? 'Uncommitted changes',
    }),
    [t],
  )

  if (summary === null) return null

  const { ahead, behind, pendingCommit } = summary

  if (ahead === 0 && behind === 0 && !pendingCommit) return null

  return (
    <span className="flex shrink-0 items-center gap-0.5 text-[11px] leading-none">
      {behind > 0 && (
        <span title={text.pull(behind)} className="flex items-center text-[color:var(--ide-ic-blue)]">
          {updateIcon(12, 1.5)}
          {behind}
        </span>
      )}

      {ahead > 0 && (
        <span title={text.push(ahead)} className="flex items-center text-[color:var(--ide-vcs-added)]">
          {pushIcon(12, 1.5)}
          {ahead}
        </span>
      )}

      {/* 待提交用分支名后面同款的 `*`：侧边栏一行放不下更多字符，与 IDE 里保持同一记号 */}
      {pendingCommit && (
        <span title={text.pending} className="font-medium text-[color:var(--ide-vcs-modified)]">
          *
        </span>
      )}
    </span>
  )
}
