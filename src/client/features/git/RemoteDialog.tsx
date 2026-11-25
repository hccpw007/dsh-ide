/**
 * Add / Edit Remote 对话框。
 *
 * Remotes 页签的新增与编辑共用这一个窗：两行表单（名字、地址）加底部按钮。
 * 与 Push 弹窗里的 Define Remote 分开，是因为两者语义不同——这里新增时同名远端必须
 * 报错，编辑时改名要走 `git remote rename`，而 Define Remote 是「有则改、无则加」。
 */
import React, { useCallback, useEffect, useState } from 'react'

import type { DialogFrameStore } from '../../../common/dialog-size'
import { useDialogFrame } from '../../../common/dialog-frame'
import type { Translate } from '../../../types/plugin'

import { addRemote, renameRemote, setRemoteUrl } from './api'

/** 弹窗默认大小：最多 620×220，刚好放下两行表单与底部按钮。 */
const INITIAL_SIZE = { widthRatio: 1, heightRatio: 1, maxWidth: 620, maxHeight: 220 }

/** 缩放下限：再小输入框与底部按钮就挤在一起。 */
const MIN_SIZE = { width: 420, height: 200 }

/** 弹窗标识：新增与编辑共享同一份尺寸记忆，两个窗长得一样。 */
const SIZE_KEY = 'git-remote'

/** 对话框模式：新增或编辑已有远端。 */
export type RemoteDialogMode = 'add' | 'edit'

/** 对话框 props。 */
export interface RemoteDialogProps {
  /** 已绑定 git 前缀的翻译函数。 */
  t: Translate
  /** 工作区根。 */
  root: string
  /** add 为新增，edit 为编辑选中的远端。 */
  mode: RemoteDialogMode
  /** 编辑时的原远端名；新增时为空串。 */
  name: string
  /** 编辑时的地址；新增时为空串。 */
  url: string
  /** 几何信息存取入口；拖拽结束后写回设置。 */
  dialogSizes: DialogFrameStore
  /**
   * 保存成功。
   * @param savedName 保存后的远端名；编辑时可能已改名，父级据此让新名字保持选中
   */
  onSaved(savedName: string): void
  /** 关闭对话框，不修改任何配置。 */
  onClose(): void
}

/**
 * 渲染 Add / Edit Remote 对话框。
 * @param props 见 RemoteDialogProps
 * @returns 遮罩 + 对话框
 */
export function RemoteDialog({
  t,
  root,
  mode,
  name,
  url,
  dialogSizes,
  onSaved,
  onClose,
}: RemoteDialogProps): React.ReactElement {
  const [remoteName, setRemoteName] = useState(name)
  /** 地址输入框的值；与 api 的 setRemoteUrl 区分，避免同名遮蔽。 */
  const [urlValue, setUrlValue] = useState(url)
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState('')
  const { style, rootRef, dragProps, handle } = useDialogFrame(dialogSizes, {
    key: SIZE_KEY,
    initial: INITIAL_SIZE,
    min: MIN_SIZE,
  })

  /**
   * 保存远端配置。
   *
   * 编辑时名字与原值不同就先重命名再改地址：`git remote set-url` 只能改已有名字的
   * 地址，改名必须单独一步，否则会留下一个旧名字的空远端。
   */
  const save = useCallback(async (): Promise<void> => {
    if (busy) return

    const nextName = remoteName.trim()
    const nextUrl = urlValue.trim()

    // 空值在宿主侧也会被拒，这里先拦一次，省掉一次往返
    if (nextName === '') {
      setErrorText(t('remoteNameRequired'))

      return
    }

    if (nextUrl === '') {
      setErrorText(t('remoteUrlRequired'))

      return
    }

    setBusy(true)
    setErrorText('')

    try {
      if (mode === 'add') {
        const result = await addRemote(root, nextName, nextUrl)

        if (!result.ok) {
          console.error('[dsh-ide] 新增远端失败:', result.error)
          setErrorText(result.error.message)

          return
        }
      } else {
        if (nextName !== name) {
          const renamed = await renameRemote(root, name, nextName)

          if (!renamed.ok) {
            console.error('[dsh-ide] 重命名远端失败:', renamed.error)
            setErrorText(renamed.error.message)

            return
          }
        }

        const updated = await setRemoteUrl(root, nextName, nextUrl)

        if (!updated.ok) {
          console.error('[dsh-ide] 改写远端地址失败:', updated.error)
          setErrorText(updated.error.message)

          return
        }
      }

      onSaved(nextName)
      onClose()
    } catch (error) { // 网络层异常不会带 ApiResult，留痕后让用户重试
      console.error('[dsh-ide] 保存远端失败:', error)
      setErrorText(String(error))
    } finally {
      setBusy(false)
    }
  }, [busy, mode, name, onClose, onSaved, remoteName, root, t, urlValue])

  // Esc 关闭、Enter 保存：与 Define Remote 及其它对话框保持同一套键盘习惯
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      // 保存进行中不允许 Esc 关闭：请求仍在写配置
      if (event.key === 'Escape') {
        if (!busy) onClose()

        return
      }

      if (event.key === 'Enter') {
        // 拦住默认行为，避免同一个回车又触发一次焦点按钮
        event.preventDefault()

        if (!busy) void save()
      }
    }

    window.addEventListener('keydown', onKeyDown, true)

    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [busy, onClose, save])

  return (
    <div
      className="fixed inset-0 z-[9998] flex items-start justify-center bg-black/30 pt-24"
      // 点击遮罩关闭；保存进行中不允许关闭
      onClick={() => {
        if (!busy) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={mode === 'add' ? t('remoteAddTitle') : t('remoteEditTitle')}
        className="relative flex flex-col overflow-hidden rounded-[12px] border border-[color:var(--ide-dialog-border)] bg-[var(--ide-dialog-bg)] shadow-2xl"
        style={style}
        ref={rootRef}
        onClick={(event) => event.stopPropagation()}
      >
        {/* 标题行：只留标题，按住可拖动弹窗位置 */}
        <div className="flex shrink-0 cursor-move select-none items-center px-5 pb-2 pt-3.5" {...dragProps}>
          {/* 对话框标题：新增或编辑远端 */}
          <span className="whitespace-nowrap text-[13px] font-bold text-[color:var(--ide-dialog-fg)]">
            {mode === 'add' ? t('remoteAddTitle') : t('remoteEditTitle')}
          </span>
        </div>

        {/* 表单：左侧字段名，右侧输入框，两行对齐 */}
        <div className="grid min-h-0 flex-1 grid-cols-[56px_1fr] items-center gap-x-3 gap-y-2.5 px-5 py-2">
          {/* 远端名字段：新增时重名会被 git 拒绝，编辑时会连同跟踪引用一起改名 */}
          <span className="text-[13px] text-[color:var(--ide-dialog-fg)]">{t('remoteNameLabel')}</span>

          <input
            autoFocus
            value={remoteName}
            onChange={(event) => setRemoteName(event.target.value)}
            aria-label={t('remoteNameLabel')}
            className="h-7 w-full min-w-0 rounded-[3px] border border-[color:var(--ide-dialog-control-border)] bg-[var(--ide-dialog-control-bg)] px-2 text-[13px] text-[color:var(--ide-dialog-fg)] outline-none focus:border-[color:var(--ide-ic-blue)]"
          />

          {/* 远端地址字段：拉取与推送共用同一个地址 */}
          <span className="text-[13px] text-[color:var(--ide-dialog-fg)]">{t('remoteUrlLabel')}</span>

          <input
            value={urlValue}
            onChange={(event) => setUrlValue(event.target.value)}
            aria-label={t('remoteUrlLabel')}
            className="h-7 w-full min-w-0 rounded-[3px] border border-[color:var(--ide-dialog-control-border)] bg-[var(--ide-dialog-control-bg)] px-2 text-[13px] text-[color:var(--ide-dialog-fg)] outline-none focus:border-[color:var(--ide-ic-blue)]"
          />
        </div>

        {errorText !== '' && <div className="shrink-0 px-5 pt-1 text-[12px] text-danger">{errorText}</div>}

        {/* 底部操作行：取消与确定 */}
        <div className="flex shrink-0 items-center justify-end gap-2.5 px-4 pb-4 pt-2">
          {/* 取消：不修改任何远端配置 */}
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="h-7 shrink-0 whitespace-nowrap rounded-[4px] border border-[color:var(--ide-dialog-control-border)] bg-[var(--ide-dialog-control-bg)] px-4 text-[13px] text-[color:var(--ide-dialog-fg)] hover:bg-[var(--ide-dialog-hover-bg)] disabled:cursor-default disabled:opacity-60"
          >
            {t('cancel')}
          </button>

          {/* 确定：写入远端配置 */}
          <button
            type="button"
            disabled={busy}
            onClick={() => void save()}
            className="h-7 shrink-0 whitespace-nowrap rounded-[4px] bg-[var(--ide-dialog-accent)] px-6 text-[13px] font-medium text-white hover:bg-[var(--ide-dialog-accent-hover)] disabled:cursor-default disabled:opacity-60"
          >
            {t('ok')}
          </button>
        </div>

        {handle}
      </div>
    </div>
  )
}
