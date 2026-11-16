/**
 * 运行面板输出区的终端渲染。
 *
 * 运行面板执行的也是终端命令，因此输出必须按终端语义呈现：ANSI 颜色、`\r` 覆盖、
 * 光标上下移动、清行清屏都是命令（`dotnet build`、`npm`、`vite`）真实使用的控制
 * 序列。只用 `<pre>` 逐段染色无法还原这些效果——进度条会被拼成几十行、中间帧会
 * 全部留在屏幕上，看上去与终端面板完全不同。
 *
 * 所以这里直接复用终端内核（xterm）渲染只读屏幕：同一段字节流在两个面板里得到
 * 同一份画面。内核走懒加载 chunk，主 bundle 不含 xterm。
 */
import React, { useEffect, useRef } from 'react'

import { readTerminalTheme } from '../../../common/terminal-theme'
import type { TerminalKernel } from '../../lazy/terminal-api'
import { loadLazyChunk } from '../../lazy/loader'

/** 运行输出保留的回滚行数：够回看一次构建，又不至于长期吃掉内存。 */
const SCROLLBACK = 5000

/** 终端内核 chunk 的形态。 */
interface TerminalChunk {
  create(options: {
    parent: HTMLElement
    theme: ReturnType<typeof readTerminalTheme>
    fontSize: number
    onData(data: string): void
    onResize(cols: number, rows: number): void
    readOnly?: boolean
    scrollback?: number
    onScrolledUp?(): void
    onScrolledToBottom?(): void
  }): TerminalKernel
}

/** 输出区终端 props。 */
export interface RunTerminalProps {
  /** 当前已累积的输出文本（含 ANSI 控制序列）。 */
  output: string
  /** 输出整段替换的次数：宿主缓冲裁剪或用户清空时变化，终端据此清屏重绘。 */
  revision: number
  /** 字号；跟随编辑器设置。 */
  fontSize: number
  /** 挂载点引用，供工具条的「滚动到底」等操作使用。 */
  kernelRef: { current: TerminalKernel | null }
}

/**
 * 判断两次输出是否仍是「在上一版之后追加」的关系。
 *
 * 宿主缓冲被裁掉开头时会整段重发，此时不能继续追加，必须重建屏幕，
 * 否则旧内容会与新的尾部拼在一起。
 * @param previous 上一次渲染的文本
 * @param next 本次文本
 * @returns 是追加关系时返回 true
 */
function isAppend(previous: string, next: string): boolean {
  return next.length >= previous.length && next.startsWith(previous)
}

/**
 * 渲染只读终端输出。
 * @param props 见 RunTerminalProps
 * @returns 终端挂载点
 */
export function RunTerminal(props: RunTerminalProps): React.ReactElement {
  const hostRef = useRef<HTMLDivElement | null>(null)
  /** 已经写进终端的文本长度；下次只需写增量。 */
  const writtenRef = useRef(0)
  /** 最近的输出全文，用于判断追加还是整段替换。 */
  const previousRef = useRef('')
  /** 已应用的整段替换序号，避免同一版重绘两次。 */
  const appliedRevisionRef = useRef(props.revision)
  const propsRef = useRef(props)
  propsRef.current = props

  /** 是否自动跟随到末尾；由终端的滚动事件驱动，向上翻阅历史时暂停。 */
  const followRef = useRef(true)

  useEffect(() => {
    const host = hostRef.current
    if (host === null) return undefined

    let alive = true
    let kernel: TerminalKernel | null = null
    let observer: ResizeObserver | null = null

    void loadLazyChunk<TerminalChunk>('terminal-kernel')
      .then((chunk) => {
        if (!alive) return

        kernel = chunk.create({
          parent: host,
          theme: readTerminalTheme(host),
          fontSize: propsRef.current.fontSize,
          // 只读屏幕：命令由运行面板工具条控制，这里不接收键盘输入
          readOnly: true,
          scrollback: SCROLLBACK,
          onData: () => undefined,
          onResize: () => undefined,
          onScrolledUp: () => {
            followRef.current = false
          },
          onScrolledToBottom: () => {
            followRef.current = true
          },
        })

        propsRef.current.kernelRef.current = kernel

        // 首个输出可能在 chunk 就绪前就到了，这里补写一次
        const pending = propsRef.current.output
        if (pending !== '') {
          kernel.write(pending)
          writtenRef.current = pending.length
          previousRef.current = pending
        }

        // 容器尺寸变化时重算行列：PTY 按固定列宽排版，屏幕列数变化会影响折行
        observer = new ResizeObserver(() => {
          try {
            kernel?.fit()
          } catch (error) { // 容器不可见时 fit 会抛错，等下一次尺寸回调即可
            console.error('[dsh-ide] 运行输出适配失败:', error)
          }
        })
        observer.observe(host)
      })
      .catch((error: unknown) => {
        console.error('[dsh-ide] 加载运行输出终端失败:', error)
      })

    return () => {
      alive = false
      observer?.disconnect()
      propsRef.current.kernelRef.current = null
      kernel?.destroy()
    }
  }, [])

  // 字号变化时重设字体度量并重排：只 fit 不会应用新字号
  useEffect(() => {
    const kernel = propsRef.current.kernelRef.current
    if (kernel === null) return

    kernel.setFontSize(props.fontSize)
  }, [props.fontSize])

  // 输出变化时写增量：追加只写尾部，整段替换则先清屏再全量重写
  useEffect(() => {
    const kernel = propsRef.current.kernelRef.current
    const next = props.output

    if (kernel === null) return

    const replaced = props.revision !== appliedRevisionRef.current

    appliedRevisionRef.current = props.revision

    // 写入完成后再滚到底：xterm 的 write 是异步渲染的，提前滚会停在旧位置
    const follow = (): void => {
      if (followRef.current) kernel.scrollToBottom()
    }

    if (replaced || !isAppend(previousRef.current, next)) {
      kernel.clear()
      writtenRef.current = 0

      if (next !== '') {
        kernel.write(next, follow)
        writtenRef.current = next.length
      }

      previousRef.current = next

      return
    }

    if (next.length === writtenRef.current) return

    kernel.write(next.slice(writtenRef.current), follow)
    writtenRef.current = next.length
    previousRef.current = next
  }, [props.output, props.revision])

  return (
    <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-code">
      <div ref={hostRef} className="absolute inset-0 px-2 py-1" />
    </div>
  )
}
