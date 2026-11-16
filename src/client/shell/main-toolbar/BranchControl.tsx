/**
 * 顶部工具栏的分支显示与切换。
 *
 * 按钮上同时显示当前分支名与同步状态：蓝色下箭头表示远端有未合并的提交，
 * 绿色上箭头表示本地有未推送的提交。点开是 IDEA 式的分支选择弹窗，
 * 弹窗里的「更新项目」入口交回调给调用方，避免这里重复一套更新流程。
 *
 * 分支名与两个箭头取自总线的 `gitBranchInfo`，与文件状态映射出自同一次
 * `git status`：这里不再自己跑 `git for-each-ref`，否则同一块界面里会出现
 * 分支名与箭头来自两次不同读取的半新半旧组合，任何一处刷新遗漏都只表现为
 * 「箭头不对」而很难查。
 */
import React, { useEffect, useSyncExternalStore, useState } from 'react'

import { cn } from '../../../common/cn'
import type { Translate } from '../../../types/plugin'
import { BranchPopup } from '../../features/git/BranchPopup'
import { GitDialogs, type GitDialogKind } from '../../features/git/GitDialogs'
import { chevronDownIcon } from '../../features/git/icons-ui'
import { branchIcon, pushIcon, updateIcon } from '../../features/git/icons-vcs'
import type { WorkbenchServices } from '../services'

/** 分支控件 props。 */
export interface BranchControlProps {
  /** 外壳翻译函数。 */
  t: Translate
  /** 工作台服务总线。 */
  services: WorkbenchServices
  /** 加载分支信息期间置为 true，供相邻按钮显示进行中文案。 */
  onBusyChange(busy: boolean): void
  /** 分支弹窗里请求更新项目。 */
  onRequestUpdate(): void
}

/**
 * 渲染当前分支按钮与分支选择弹窗。
 * @param props 见 BranchControlProps
 * @returns 分支格与分支弹窗
 */
export function BranchControl({
  t,
  services,
  onBusyChange,
  onRequestUpdate,
}: BranchControlProps): React.ReactElement {
  /** 分支名、领先/落后与待提交标记；与文件状态映射同一份广播。 */
  const branchInfo = useSyncExternalStore(
    (listener) => services.subscribeGitStatus(listener),
    () => services.gitBranchInfo(),
    () => services.gitBranchInfo(),
  )
  const { branch, ahead, behind, pendingCommit } = branchInfo
  /** 分支弹窗的位置；null 表示关闭。 */
  const [branchPopup, setBranchPopup] = useState<{ x: number; y: number } | null>(null)
  /** 提交/推送对话框；null 表示都没打开。 */
  const [dialog, setDialog] = useState<GitDialogKind | null>(null)

  /**
   * 分支信息是否还没到。
   *
   * 忽略集合随同一份状态一起回来，用「还没读到过」表示加载中：相邻的更新按钮
   * 据此显示刷新中文案，不必再为分支单独维护一个加载标记。
   */
  const busy = services.gitIgnored() === null

  // 加载状态要通知工具栏的更新按钮，它的文案随这个值切换
  useEffect(() => {
    onBusyChange(busy)
  }, [busy, onBusyChange])

  return (
    <>
      {/* 当前分支：点开 IDEA 式的分支选择弹窗 */}
      <button
        type="button"
        title={t('shell.selectBranch')}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect()
          setBranchPopup({ x: rect.left, y: rect.bottom + 4 })
        }}
        className="flex h-6 max-w-64 items-center gap-1.5 rounded px-1.5 text-xs text-primary transition-colors hover:bg-surface2"
      >
        {branchIcon(15, 1.5)}

        <span className="truncate font-medium">{branch === '' ? t('shell.detachedHead') : branch}</span>

        {/* 待提交标记：工作区有未提交的改动时在分支名后紧跟一个 *，与 IDEA 的分支控件一致 */}
        {pendingCommit && (
          // 抵消按钮 gap 后留 3px 间隔；星号比分支名大一号才够醒目，配合下移让它在小写字高里居中
          <span
            className="-ml-[3px] shrink-0 translate-y-[2px] text-[14px] leading-none font-medium"
            title={t('shell.branchPendingCommit')}
          >
            *
          </span>
        )}

        {/* 同步状态：蓝色斜向下箭头 = 远端有未合并的提交，绿色斜向上箭头 = 本地有未推送的提交 */}
        {(behind > 0 || ahead > 0) && (
          <span className="flex shrink-0 items-center">
            {behind > 0 && (
              <span
                title={t('git.commitsToPull').replace('{count}', String(behind))}
                className="flex items-center text-[color:var(--ide-ic-blue)]"
              >
                {updateIcon(12, 1.5)}
              </span>
            )}

            {/* 图标自带左右留白，两个箭头相邻时用负边距抵消，视觉上才真正挨在一起 */}
            {ahead > 0 && (
              <span
                title={t('git.commitsToPush').replace('{count}', String(ahead))}
                className={cn(
                  'flex items-center text-[color:var(--ide-vcs-added)]',
                  behind > 0 ? '-ml-[1px]' : undefined,
                )}
              >
                {pushIcon(12, 1.5)}
              </span>
            )}
          </span>
        )}

        {chevronDownIcon()}
      </button>

      {/* 分支选择弹窗：定位在分支按钮下方，切换成功后刷新工具栏上的分支名 */}
      {branchPopup !== null && (
        <BranchPopup
          t={t}
          services={services}
          anchor={branchPopup}
          onClose={() => setBranchPopup(null)}
          onCheckedOut={() => services.refreshGitStatus()}
          onRequestUpdate={onRequestUpdate}
          onRequestCommit={() => {
            setBranchPopup(null)
            setDialog('commit')
          }}
          onRequestPush={() => {
            setBranchPopup(null)
            setDialog('push')
          }}
        />
      )}

      {/* 提交/推送对话框：分支弹窗里的固定动作直接打开，与工具栏按钮同一套弹窗 */}
      <GitDialogs t={t} services={services} open={dialog} onClose={() => setDialog(null)} />
    </>
  )
}
