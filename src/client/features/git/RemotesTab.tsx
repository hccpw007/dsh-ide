/**
 * Git 面板的 Remotes 页签。
 *
 * 用来管理仓库配置的远端：顶部一条横向图标条做新增 / 移除 / 编辑，下面是一张
 * Name / URL 两列的表格。选中行后图标条才可用，避免误删；双击行等同于编辑。
 *
 * 远端列表来自 `git remote -v`，新增、改名与改地址之后要同时刷新状态栏与分支树，
 * 否则它们仍按旧的远端名推导上游。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { cn } from '../../../common/cn'
import type { Translate } from '../../../types/plugin'
import { ConfirmDialog, type ConfirmRequest } from '../../common/ConfirmDialog'
import type { IdeServices } from '../../shell/contract'

import { readRemotes, removeRemote, type GitRemote } from './api'
import { useIconTooltip } from './icon-tooltip'
import { minusIcon, pencilIcon, plusIcon, refreshIcon } from './icons-ui'
import { RemoteDialog, type RemoteDialogMode } from './RemoteDialog'

/** 表格列宽（px）：名字列固定，地址列吃掉剩余宽度，与 IDEA 的列宽比例一致。 */
const NAME_COLUMN_WIDTH = 180

/** 表格行高（px），与分支树的紧凑行高一致。 */
const ROW_HEIGHT = 23

/** Remotes 页签 props。 */
export interface RemotesTabProps {
  /** 已绑定 git 前缀的翻译函数。 */
  t: Translate
  /** 工作台服务总线。 */
  services: IdeServices
  /** 工作区根。 */
  root: string
}

/** 新增或编辑对话框的初始值。 */
interface RemoteDialogState {
  /** 新增或编辑。 */
  mode: RemoteDialogMode
  /** 编辑时的原远端名；新增时为空串。 */
  name: string
  /** 编辑时的地址；新增时为空串。 */
  url: string
}

/**
 * 渲染 Remotes 页签。
 * @param props 见 RemotesTabProps
 * @returns 图标条与远端表格
 */
export function RemotesTab({ t, services, root }: RemotesTabProps): React.ReactElement {
  const [remotes, setRemotes] = useState<GitRemote[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [dialog, setDialog] = useState<RemoteDialogState | null>(null)
  /** 待确认的移除动作；复用通用确认框，与其它删除入口表现一致。 */
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)

  /** 悬停提示；事件挂在包裹层上，禁用的图标项同样能弹出。 */
  const hostRef = useRef<HTMLDivElement>(null)
  const tooltip = useIconTooltip(hostRef)

  /** 重新读取远端列表。 */
  const refresh = useCallback(async (): Promise<void> => {
    if (root === '') {
      setRemotes([])

      return
    }

    const result = await readRemotes(root)

    if (!result.ok) {
      // 不是仓库属于正常状态，不当作错误弹提示
      setRemotes([])
      setError(result.error.code === 'GIT_NOT_REPOSITORY' ? '' : result.error.message)

      return
    }

    setRemotes(result.value.remotes)
    setError('')
  }, [root])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // 其它页签与工具栏执行拉取、推送或新建远端后列表可能变化，跟着重读
  useEffect(() => services.subscribeGitStatus(() => void refresh()), [refresh, services])

  // 列表刷新后丢弃已经不存在的选中项，避免图标条指向一个已删除的远端
  useEffect(() => {
    if (selected !== null && !remotes.some((item) => item.name === selected)) setSelected(null)
  }, [remotes, selected])

  /** 当前选中的远端；没有选中时为 null。 */
  const selectedRemote = useMemo(
    () => remotes.find((item) => item.name === selected) ?? null,
    [remotes, selected],
  )

  /**
   * 移除一个远端：先二次确认，再重读列表。
   * @param remote 远端
   */
  const remove = useCallback(
    async (remote: GitRemote): Promise<void> => {
      setBusy(true)

      try {
        const result = await removeRemote(root, remote.name)

        if (!result.ok) {
          setError(result.error.message)

          return
        }

        setError('')
        await refresh()
        // 远端没了，分支树里的 Remote 分组与同步箭头都要跟着更新
        services.refreshGitStatus()
        services.invalidate()
        services.toast('success', t('remoteRemoved'))
      } finally {
        setBusy(false)
      }
    },
    [refresh, root, services, t],
  )

  /**
   * 打开移除确认框。
   * @param remote 远端
   */
  const askRemove = useCallback(
    (remote: GitRemote): void => {
      setConfirm({
        title: t('remoteRemove'),
        message: t('remoteRemoveConfirm').replace('{name}', remote.name),
        confirmLabel: t('remoteRemove'),
        cancelLabel: t('cancel'),
        // 移除远端不可撤销，主按钮用错误色
        danger: true,
        run: () => void remove(remote),
      })
    },
    [remove, t],
  )

  /**
   * 打开编辑对话框。
   * @param remote 远端
   */
  const openEdit = useCallback((remote: GitRemote): void => {
    setDialog({ mode: 'edit', name: remote.name, url: remote.url })
  }, [])

  /** 图标条：顺序与 IDEA 的 Remotes 页签一致，未选中时后两项置灰。 */
  const actions: { id: string; title: string; icon: React.ReactNode; disabled: boolean; run(): void }[] = [
    {
      id: 'add',
      title: t('remoteAdd'),
      icon: plusIcon(),
      disabled: busy,
      run: () => setDialog({ mode: 'add', name: '', url: '' }),
    },
    {
      id: 'remove',
      title: selectedRemote === null ? t('selectRemoteFirst') : t('remoteRemove'),
      icon: minusIcon(),
      disabled: busy || selectedRemote === null,
      run: () => {
        if (selectedRemote !== null) askRemove(selectedRemote)
      },
    },
    {
      id: 'edit',
      title: selectedRemote === null ? t('selectRemoteFirst') : t('remoteEdit'),
      icon: pencilIcon(),
      disabled: busy || selectedRemote === null,
      run: () => {
        if (selectedRemote !== null) openEdit(selectedRemote)
      },
    },
    {
      id: 'refresh',
      title: t('refresh'),
      icon: refreshIcon(),
      disabled: busy,
      run: () => void refresh(),
    },
  ]

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 图标条：新增 / 移除 / 编辑 / 刷新 */}
      <div ref={hostRef} className="flex h-8 shrink-0 items-center gap-0.5 border-b border-line1 px-2">
        {actions.map((action) => (
          // 包裹层接管鼠标事件：disabled 按钮自己不派发事件，提示会跟着失效
          <span
            key={action.id}
            className="flex"
            onMouseEnter={(event) =>
              tooltip.show({ text: action.title, anchor: event.currentTarget.getBoundingClientRect(), side: 'bottom' })
            }
            onMouseLeave={tooltip.hide}
          >
            <button
              type="button"
              aria-label={action.title}
              disabled={action.disabled}
              onClick={action.run}
              className={cn(
                'flex h-6 w-6 items-center justify-center rounded transition-colors',
                action.disabled
                  ? 'cursor-default text-secondary/40'
                  : 'text-secondary hover:bg-surface2 hover:text-primary',
              )}
            >
              {action.icon}
            </button>
          </span>
        ))}

        {tooltip.layer}
      </div>

      {root === '' && <div className="px-3 py-3 text-xs text-secondary">{t('noSession')}</div>}

      {error !== '' && <div className="px-2 py-1.5 text-xs text-danger">{error}</div>}

      {root !== '' && remotes.length === 0 && (
        <div className="px-3 py-3 text-xs text-secondary">{t('remotesEmpty')}</div>
      )}

      {remotes.length > 0 && (
        <div className="min-h-0 flex-1 overflow-auto [scrollbar-gutter:stable]">
          {/* 表头：Name / URL 两列，与下方行的列宽严格对齐 */}
          <div className="flex h-7 items-center border-b border-line1 text-xs font-semibold text-primary">
            <span className="shrink-0 px-2" style={{ width: NAME_COLUMN_WIDTH }}>
              {t('remoteNameColumn')}
            </span>

            <span className="min-w-0 flex-1 px-2">{t('remoteUrlColumn')}</span>
          </div>

          {remotes.map((remote) => {
            const active = remote.name === selected

            return (
              // 行用 button：单击选中、双击编辑，与分支树的行同样可键盘聚焦
              <button
                key={remote.name}
                type="button"
                aria-pressed={active}
                title={remote.url}
                onClick={() => setSelected(remote.name)}
                onDoubleClick={() => openEdit(remote)}
                onKeyDown={(event) => {
                  // 回车进入编辑：与双击同一个动作，键盘也能改配置
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    openEdit(remote)
                  }
                }}
                style={{ height: ROW_HEIGHT }}
                className={cn(
                  'flex w-full items-center text-left text-xs',
                  active ? 'bg-treeselected text-white' : 'text-primary hover:bg-surface2/60',
                )}
              >
                {/* 远端名 */}
                <span className="min-w-0 shrink-0 truncate px-2" style={{ width: NAME_COLUMN_WIDTH }}>
                  {remote.name}
                </span>

                {/* 远端地址；完整值放在行的提示里，长地址在这里按列宽截断 */}
                <span className="min-w-0 flex-1 truncate px-2">{remote.url}</span>
              </button>
            )
          })}
        </div>
      )}

      {dialog !== null && (
        <RemoteDialog
          t={t}
          root={root}
          mode={dialog.mode}
          name={dialog.name}
          url={dialog.url}
          dialogSizes={services.dialogSizes}
          onSaved={(savedName) => {
            // 先重读再选中：新增的名字只存在于新列表里，提前设置会被「已不存在的选中项」
            // 的清理逻辑当成脏值清掉，列表刷新完就表现为「刚加的远端没有选中」
            void (async () => {
              await refresh()
              setSelected(savedName)
              // 远端改名会改写分支上游：状态栏、分支树、待提交标记都要跟着刷新
              services.refreshGitStatus()
              services.invalidate()
            })()
          }}
          onClose={() => setDialog(null)}
        />
      )}

      {confirm !== null && (
        <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} dialogSizes={services.dialogSizes} />
      )}
    </div>
  )
}
