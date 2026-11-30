/**
 * 运行面板右侧的输出区。
 *
 * 上面是 IDEA 风格的窄工具条（重跑、停止、滚动到底、清空、更多），下面是输出。
 *
 * 输出按终端语义渲染（见 `RunTerminal`）：宿主侧命令已经放进 PTY 执行，命令看到
 * 的是真终端，因此这里必须用终端内核解析控制序列——ANSI 颜色、`\r` 覆盖的进度条、
 * 光标上移重绘、清行清屏都能还原成与终端面板一致的画面。
 */
import React from 'react'

import type { TerminalKernel } from '../../lazy/terminal-api'

import { RunTerminal } from './RunTerminal'
import type { RunProcess } from './api'

/** 输出区 props。 */
export interface RunOutputProps {
  /** 当前实例；没有时输出区保持空白。 */
  process: RunProcess | undefined
  /** 输出文本。 */
  output: string
  /** 输出整段替换的次数；变化时终端清屏重绘。 */
  revision: number
  /** 是否还有运行中的实例。 */
  running: boolean
  /** 终端字号。 */
  fontSize: number
  /** 滚动到底。 */
  onScrollToEnd(): void
  /** 清空本地输出。 */
  onClear(): void
  /** 重跑。 */
  onRestart(): void
  /** 停止。 */
  onStop(): void
  /** 更多操作。 */
  onMore(event: React.MouseEvent): void
  /** 终端内核引用，供外层执行滚动到底等操作。 */
  kernelRef: { current: TerminalKernel | null }
  /** 复制执行的命令；由外层写入剪贴板并给出提示。 */
  onCopyCommand(command: string): void
  /** 翻译函数：工具条提示跟随 IDE 语言。 */
  t(key: string): string
}

/**
 * 渲染输出区。
 * @param props 见 RunOutputProps
 * @returns 工具条 + 输出
 */
export function RunOutput(props: RunOutputProps): React.ReactElement {
  /** 当前实例的命令行；没有实例时为 undefined，复制按钮随之隐藏。 */
  const command = props.process?.command

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-code">
      {/* 工具条：与 IDEA 的服务输出工具条同序 */}
      <div className="flex h-7 shrink-0 items-center gap-0.5 border-b border-line1 bg-surface1 px-1.5">
        <ToolIcon label={props.t('restart')} onClick={props.onRestart} disabled={props.process === undefined}>
          {restartIcon()}
        </ToolIcon>

        <ToolIcon label={props.t('stop')} onClick={props.onStop} disabled={!props.running} danger>
          {stopIcon()}
        </ToolIcon>

        <span className="mx-1 h-3.5 w-px bg-line1" />

        <ToolIcon label={props.t('toolbarScrollToEnd')} onClick={props.onScrollToEnd}>
          {scrollEndIcon()}
        </ToolIcon>

        <ToolIcon label={props.t('clear')} onClick={props.onClear}>
          {clearIcon()}
        </ToolIcon>

        <ToolIcon label={props.t('toolbarMore')} onClick={props.onMore}>
          {moreIcon()}
        </ToolIcon>
      </div>

      {/* 执行的命令：启动后作为首行回显，不占工具条。
          未启动（无实例，或实例已退出且没产出任何输出）时整块留空，不显示命令与占位文案 */}
      {command !== undefined && (props.running || props.output !== '') && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-line1 px-1.5 py-1">
          {/* 复制命令：把命令行原样放进剪贴板，便于在终端里重跑或改参数 */}
          <button
            type="button"
            title={props.t('copyCommand')}
            aria-label={props.t('copyCommand')}
            onClick={() => props.onCopyCommand(command)}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-secondary transition-colors hover:bg-surface2 hover:text-primary"
          >
            {copyIcon()}
          </button>

          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-secondary" title={command}>
            {command}
          </span>
        </div>
      )}

      {/* 输出屏幕：按终端语义渲染 ANSI 颜色与光标控制 */}
      <RunTerminal
        output={props.output}
        revision={props.revision}
        fontSize={props.fontSize}
        kernelRef={props.kernelRef}
      />
    </div>
  )
}

/** 工具条上的小图标按钮。 */
function ToolIcon({
  label,
  onClick,
  disabled,
  danger,
  children,
}: {
  label: string
  onClick(event: React.MouseEvent): void
  /** 禁用。 */
  disabled?: boolean
  /** 用错误色（停止按钮）。 */
  danger?: boolean
  children: React.ReactNode
}): React.ReactElement {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled === true}
      onClick={onClick}
      className={
        disabled === true
          ? 'flex h-5 w-5 items-center justify-center rounded p-0 text-secondary/40'
          : danger === true
            ? 'flex h-5 w-5 items-center justify-center rounded p-0 text-danger transition-colors hover:bg-surface2'
            : 'flex h-5 w-5 items-center justify-center rounded p-0 text-secondary transition-colors hover:bg-surface2 hover:text-primary'
      }
    >
      {children}
    </button>
  )
}

/** 图标画法：统一 16px 线性，与 IDEA 工具条图标尺寸一致；shrink-0 防 flex 压缩变形。 */
function icon(path: React.ReactNode): React.ReactNode {
  return (
    <svg className="shrink-0" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {path}
    </svg>
  )
}

/** 重跑。 */
function restartIcon(): React.ReactNode {
  return icon(<path d="M13 8a5 5 0 1 1-1.8-3.85M13 2.6v3.2h-3.2" />)
}

/** 复制命令：两页叠放的方框，线宽与工具条图标一致。 */
function copyIcon(): React.ReactNode {
  return (
    <svg className="shrink-0" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5.2" y="5.2" width="8.2" height="8.2" rx="1.2" />
      <path d="M10.8 5.2V3.4a1.2 1.2 0 0 0-1.2-1.2H4.4a1.2 1.2 0 0 0-1.2 1.2v5.2a1.2 1.2 0 0 0 1.2 1.2h.8" />
    </svg>
  )
}

/** 停止：实心方块。 */
function stopIcon(): React.ReactNode {
  return (
    <svg className="shrink-0" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <rect x="3" y="3" width="10" height="10" rx="1.5" />
    </svg>
  )
}

/** 滚动到底。 */
function scrollEndIcon(): React.ReactNode {
  return icon(<path d="M8 2.8v8.4M4.6 8 8 11.4 11.4 8M2.8 13.6h10.4" />)
}

/** 清空。 */
function clearIcon(): React.ReactNode {
  return icon(
    <>
      <path d="M3 4.6h10M6.2 4.6V3.2h3.6v1.4" />
      <path d="M4.6 4.6 5.4 13h5.2l.8-8.4" />
    </>,
  )
}

/** 更多。 */
function moreIcon(): React.ReactNode {
  return (
    <svg className="shrink-0" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="8" cy="3.4" r="1.2" />
      <circle cx="8" cy="8" r="1.2" />
      <circle cx="8" cy="12.6" r="1.2" />
    </svg>
  )
}
