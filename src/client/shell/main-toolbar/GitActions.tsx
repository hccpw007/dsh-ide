/**
 * 顶部工具栏的 Git 与视图动作。
 *
 * Add 依赖项目树选中项与 Git 状态（决定能不能点）；Show Diff 的动作对象按最后聚焦的
 * 区域取——文件区的项目树选中项、编辑区的活动文件、Git 面板里选中的变更文件，三者都
 * 要求该文件确实有变更。其余按钮要么打开弹窗（Commit / Rollback），要么把动作转成
 * 服务总线上的意图（Push 打开推送弹窗，Show History 打开 Git 面板的文件历史页签）。
 * 刷新按钮留在主工具栏，这里不含它。
 */
import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'

import type { Translate } from '../../../types/plugin'
import { featureTranslate } from '../../../common/locale'
import { MessageDialog } from '../../common/MessageDialog'
import { ConflictsDialog } from '../../features/conflicts/ConflictsDialog'
import { subscribeConflicts, takeConflictsRequest, type ConflictsRequest } from '../../features/conflicts/conflicts-request'
import { addSelection, canAddSelection } from '../../features/git/add-selection'
import { readStatus } from '../../features/git/api'
import { CommitDialog } from '../../features/git/CommitDialog'
import { clockIcon } from '../../features/git/icons-ui'
import { nodeLineIcon, pushIcon, rollbackIcon, updateIcon } from '../../features/git/icons-vcs'
import { PushDialog } from '../../features/git/PushDialog'
import { subscribePushDialog, takePushDialogRequest } from '../../features/git/push-request'
import { RollbackDialog } from '../../features/git/RollbackDialog'
import type { WorkbenchServices } from '../services'

import { plusIcon, swapArrowsIcon } from './icons'
import { ToolButton } from './ToolButton'

/** Git 动作组 props。 */
export interface GitActionsProps {
  /** 外壳翻译函数。 */
  t: Translate
  /** 工作台服务总线。 */
  services: WorkbenchServices
  /** 工作区根。 */
  root: string
  /** 分支信息加载中：更新按钮显示刷新中文案。 */
  busy: boolean
  /** 打开 Update Project 对话框。 */
  onRequestUpdate(): void
}

/**
 * Show Diff 的目标文件。
 *
 * `staged` 为 null 表示来源只提供了路径（项目树、编辑器），需要读一次 Git 状态判断
 * 差异该看工作区还是索引区；Git 面板本身知道选中项属于哪一组，直接带上。
 */
interface DiffTarget {
  path: string
  staged: boolean | null
}

/**
 * 渲染 Add / Update / Push / Commit / Show Diff / Rollback / Show History 一串按钮。
 * @param props 见 GitActionsProps
 * @returns 按钮组与 Commit、Rollback 两个弹窗
 */
export function GitActions({
  t,
  services,
  root,
  busy,
  onRequestUpdate,
}: GitActionsProps): React.ReactElement {
  /** Commit 弹窗是否打开。 */
  const [commitOpen, setCommitOpen] = useState(false)
  /** 没有可提交变更时的信息提示是否打开。 */
  const [emptyCommitOpen, setEmptyCommitOpen] = useState(false)
  /** Rollback Changes 对话框是否打开。 */
  const [rollbackOpen, setRollbackOpen] = useState(false)
  /** Push Commits 对话框是否打开。 */
  const [pushOpen, setPushOpen] = useState(false)
  /** 待展示的冲突窗口请求；git 写操作遇到冲突时写入。 */
  const [conflictsRequest, setConflictsRequest] = useState<ConflictsRequest | null>(null)

  /** 冲突窗口的翻译函数必须稳定，否则窗口内的回调会反复重建。 */
  const conflictsTranslate = useMemo(() => featureTranslate(t, 'conflicts'), [t])

  // 冲突请求可能在工具栏挂载之前就已发出（例如自动更新工程）：先取一次待办，再订阅后续请求
  useEffect(() => {
    const pendingRequest = takeConflictsRequest()
    if (pendingRequest !== null) setConflictsRequest(pendingRequest)

    return subscribeConflicts(setConflictsRequest)
  }, [])

  // 推送请求来自 Git 面板的分支菜单：先取一次挂载前的待办，再订阅后续请求；对话框只有一个实例
  useEffect(() => {
    if (takePushDialogRequest()) setPushOpen(true)

    return subscribePushDialog(() => setPushOpen(true))
  }, [])

  /** Commit 弹窗的翻译函数必须稳定，否则弹窗内的回调会反复重建。 */
  const gitTranslate = useMemo(() => featureTranslate(t, 'git'), [t])

  // 项目树选中项与 Git 状态：决定顶部 Add 能不能点
  // 订阅函数必须稳定：内联函数每次渲染都会退订再重订
  const subscribeSelection = useCallback((listener: () => void) => services.subscribeSelection(listener), [services])
  const subscribeGitStatus = useCallback((listener: () => void) => services.subscribeGitStatus(listener), [services])
  const subscribeActiveFile = useCallback((listener: () => void) => services.subscribeActiveFile(listener), [services])
  const subscribeFocusArea = useCallback((listener: () => void) => services.subscribeFocusArea(listener), [services])
  const subscribeGitPanelSelection = useCallback(
    (listener: () => void) => services.subscribeGitPanelSelection(listener),
    [services],
  )

  const selection = useSyncExternalStore(subscribeSelection, () => services.selection(), () => services.selection())
  const gitStatus = useSyncExternalStore(subscribeGitStatus, () => services.gitStatus(), () => services.gitStatus())
  // 编辑器当前文件：Show History 以它为对象，Show Diff 在焦点位于编辑区时以它为对象
  const activeFile = useSyncExternalStore(subscribeActiveFile, () => services.activeFile(), () => services.activeFile())
  // 焦点区域与 Git 面板选中项：决定 Show Diff 的对象与可用状态
  const focusArea = useSyncExternalStore(subscribeFocusArea, () => services.focusArea(), () => services.focusArea())
  const gitPanelSelection = useSyncExternalStore(
    subscribeGitPanelSelection,
    () => services.gitPanelSelection(),
    () => services.gitPanelSelection(),
  )

  /**
   * 选中项是否可以加入索引。
   *
   * 目录模式下要扫一遍状态表找未跟踪文件；工具栏每次渲染都重算一次没有意义，
   * 只有选中项或 Git 状态变化时才需要重新判断。
   */
  const canAdd = useMemo(
    () => (selection === null ? false : canAddSelection(selection, gitStatus)),
    [gitStatus, selection],
  )

  /** Add 按钮不可用的原因；undefined 表示可以对选中项执行 add。 */
  const addUnavailable =
    selection === null ? t('git.addRequiresSelection') : canAdd ? undefined : t('git.addNothingToAdd')

  /**
   * Show Diff 的当前对象：按最后聚焦的区域在项目树、编辑区、Git 面板之间取。
   *
   * 焦点在编辑区时用活动文件而不是项目树选中项——用户正在看的那篇文件才是要比对的；
   * 焦点在 Git 面板时用面板里选中的变更文件。三者都只认单个文件：目录、空选中项与
   * 差异/设置这类非文件标签都没有可比对的两侧内容。
   */
  const diffTarget = useMemo<DiffTarget | null>(() => {
    if (focusArea === 'git') {
      return gitPanelSelection === null ? null : { path: gitPanelSelection.path, staged: gitPanelSelection.staged }
    }

    if (focusArea === 'editor') {
      return activeFile === null ? null : { path: activeFile, staged: null }
    }

    // 文件区，以及还没聚焦过任何区域时的默认行为：沿用项目树选中项
    if (selection === null || selection.directory) return null

    return { path: selection.path, staged: null }
  }, [activeFile, focusArea, gitPanelSelection, selection])

  /** Show Diff 不可用的原因；undefined 表示可以对当前焦点对象查看差异。 */
  const diffUnavailable = useMemo(() => {
    if (diffTarget === null) {
      if (focusArea === 'git') return t('shell.diffRequiresGitSelection')
      if (focusArea === 'editor') return t('shell.diffRequiresOpenFile')

      return selection === null ? t('shell.diffRequiresSelection') : t('shell.diffRequiresFile')
    }

    // 与版本库一致的文件没有可比对的两侧内容；三类来源用同一份 Git 状态判定
    return gitStatus.get(diffTarget.path) === undefined ? t('shell.diffNoChanges') : undefined
  }, [diffTarget, focusArea, gitStatus, selection, t])

  /** 把项目树选中项加入 Git 索引；完成后在右下角提示结果。 */
  const addSelected = useCallback((): void => {
    if (selection === null) return

    // 项目根用工作区目录名做提示文案，其余直接用相对路径
    const label = selection.path === '' ? (root.split('/').pop() ?? root) : selection.path

    void addSelection(root, selection, label, services, t)
  }, [root, selection, services, t])

  /**
   * 在编辑区打开当前焦点对象的差异。
   *
   * 改动可能只在索引区（已暂存）也可能在工作区：Git 面板的选中项自带归属，直接用；
   * 项目树与编辑器只有路径，读一次状态后再决定取哪边，否则对已全部暂存的文件会
   * 打开一份「没有差异」。
   */
  const showTargetDiff = useCallback((): void => {
    if (diffTarget === null) return

    const { path, staged } = diffTarget

    if (staged !== null) {
      services.openDiff({ kind: 'worktree', path, staged })

      return
    }

    void readStatus(root)
      .then((result) => {
        if (!result.ok) {
          services.openDiff({ kind: 'worktree', path, staged: false })

          return
        }

        // 工作区还有改动（含未跟踪与冲突）时看工作区；只在索引区有时才看索引区
        const dirty = [...result.value.unstaged, ...result.value.untracked, ...result.value.conflicted]
        const onlyStaged = dirty.every((change) => change.path !== path)

        services.openDiff({ kind: 'worktree', path, staged: onlyStaged })
      })
      .catch((error: unknown) => {
        console.error('[dsh-ide] 读取 Git 状态失败，改为打开工作区差异:', error)
        services.openDiff({ kind: 'worktree', path, staged: false })
      })
  }, [diffTarget, root, services])

  /**
   * 打开提交弹窗。
   *
   * 工作区没有任何变更（含未跟踪文件）时不弹空列表的提交框，按 IDEA 的做法给一条
   * 信息提示，说明这次没什么可提交。
   */
  const openCommit = useCallback((): void => {
    if (gitStatus.size === 0) {
      setEmptyCommitOpen(true)

      return
    }

    setCommitOpen(true)
  }, [gitStatus])

  /**
   * 打开编辑器当前文件的提交历史。
   *
   * 没有打开文件时只提示不新建页签：历史页签的标题与内容都以具体文件为准，
   * 没有对象时开一个空的 History 页签只会让用户困惑。
   */
  const showFileHistory = useCallback((): void => {
    if (activeFile === null) {
      services.toast('info', t('shell.historyRequiresFile'))

      return
    }

    services.requestFileHistory(activeFile)
  }, [activeFile, services, t])

  return (
    <>
      {/* Add：把项目树里选中的文件或文件夹加入 Git 索引 */}
      <ToolButton label={t('shell.add')} unavailable={addUnavailable} onClick={addSelected}>
        {plusIcon()}
      </ToolButton>

      {/* 更新工程：弹出方式选择对话框，按合并或变基把上游合入当前分支 */}
      <ToolButton label={busy ? t('shell.refreshing') : t('shell.updateProject')} onClick={onRequestUpdate}>
        {updateIcon()}
      </ToolButton>

      {/* 推送：打开 Push Commits 弹窗，按上游区间列出提交与文件，可强制推送与推送标签 */}
      <ToolButton
        label={t('shell.push')}
        unavailable={root === '' ? t('git.noSession') : undefined}
        onClick={() => setPushOpen(true)}
      >
        {pushIcon()}
      </ToolButton>

      {/* 提交：打开 Commit 弹窗，由弹窗选择变更并填写提交信息；没有变更时只提示 */}
      <ToolButton label={t('shell.commit')} onClick={openCommit}>
        {nodeLineIcon()}
      </ToolButton>

      {/* 显示差异：按最后聚焦的区域取对象（文件区选中项 / 编辑区活动文件 / Git 面板选中项），
          正文与 Git 面板的内嵌差异同一套 */}
      <ToolButton label={t('shell.showDiff')} unavailable={diffUnavailable} onClick={showTargetDiff}>
        {swapArrowsIcon()}
      </ToolButton>

      {/* 回滚：打开 Rollback Changes 对话框，勾选要回滚的文件 */}
      <ToolButton label={t('shell.rollback')} onClick={() => setRollbackOpen(true)}>
        {rollbackIcon()}
      </ToolButton>

      {/* 查看历史：为编辑器当前文件打开 Git 面板的历史页签；没有打开文件时只提示 */}
      <ToolButton label={t('shell.showHistory')} onClick={showFileHistory}>
        {clockIcon()}
      </ToolButton>

      {/* Commit 弹窗：复刻 IDEA 的提交对话框，勾选文件并填写提交信息 */}
      {commitOpen && (
        <CommitDialog t={gitTranslate} services={services} onClose={() => setCommitOpen(false)} />
      )}

      {/* 没有可提交变更时的信息提示：只有一个 OK */}
      {emptyCommitOpen && (
        <MessageDialog
          request={{
            title: gitTranslate('nothingToCommitTitle'),
            message: gitTranslate('noChangesDetected'),
            okLabel: gitTranslate('ok'),
          }}
          onClose={() => setEmptyCommitOpen(false)}
          dialogSizes={services.dialogSizes}
        />
      )}

      {/* Rollback Changes 对话框：回滚后刷新分支领先/落后与工具栏状态 */}
      {rollbackOpen && (
        <RollbackDialog
          t={gitTranslate}
          services={services}
          root={root}
          onClose={() => setRollbackOpen(false)}
          onRolledBack={() => services.refreshGitStatus()}
        />
      )}

      {/* Push Commits 对话框：推送成功后刷新分支领先/落后与工具栏状态 */}
      {pushOpen && (
        <PushDialog t={gitTranslate} services={services} root={root} onClose={() => setPushOpen(false)} />
      )}

      {/* 冲突列表窗：更新工程或推送被拒后的自动合并遇到冲突时弹出 */}
      {conflictsRequest !== null && (
        <ConflictsDialog
          t={conflictsTranslate}
          services={services}
          root={root}
          onClose={() => setConflictsRequest(null)}
          onFinished={conflictsRequest.onFinished}
        />
      )}
    </>
  )
}
