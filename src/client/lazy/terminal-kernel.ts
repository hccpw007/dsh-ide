/**
 * 终端内核：xterm.js 的封装。
 *
 * 本文件属于懒加载 chunk，不进主 bundle。主题完全由宿主令牌的当前值填充，
 * 明暗切换时由外层重新创建或更新主题，因此终端不会在浅色界面里留下黑底。
 */
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import terminalStyles from '@xterm/xterm/css/xterm.css'

import type { TerminalKernel, TerminalKernelModule, TerminalKernelOptions } from './terminal-api'
import { installTerminalLinks } from './terminal-links'

/** 样式表标记：插件入口卸载时按它统一清理。 */
const STYLE_MARKER = 'dsh-ide-terminal'

/**
 * 注入 xterm 自带样式。
 *
 * xterm 的 DOM 结构依赖自己的类名，缺少这份样式时字符会重叠成一团。
 * 判重必须以 DOM 里是否真的存在为准，不能用模块级布尔量：插件卸载会删掉
 * 这个 <style>，而 chunk 模块在插件热重载后不会重新求值——标记仍是 true、
 * 样式却已经没了，终端会出现字符重叠与行高塌陷，只有整页刷新才能恢复。
 */
function injectStyles(): void {
  if (document.querySelector(`style[data-dsh-plugin="${STYLE_MARKER}"]`) !== null) return

  const style = document.createElement('style')
  style.setAttribute('data-dsh-plugin', STYLE_MARKER)
  style.textContent = terminalStyles
  document.head.appendChild(style)
}

/**
 * 创建终端实例。
 * @param options 创建参数
 * @returns 终端内核
 */
function create(options: TerminalKernelOptions): TerminalKernel {
  injectStyles()

  const terminal = new Terminal({
    fontSize: options.fontSize,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    // 运行面板的输出区只读：命令由面板自己的工具条控制，屏幕不抢键盘
    disableStdin: options.readOnly === true,
    cursorBlink: true,
    scrollback: options.scrollback ?? 1000,
    theme: {
      // ANSI 色板先铺开：缺项时 xterm 按自身默认值补齐，不会留下空色
      ...options.theme.ansi,
      background: options.theme.background,
      foreground: options.theme.foreground,
      cursor: options.theme.cursor,
      selectionBackground: options.theme.selectionBackground,
    },
    allowProposedApi: true,
  })

  const fit = new FitAddon()
  terminal.loadAddon(fit)
  terminal.open(options.parent)

  // 输出里的 URL 变成可点击链接：终端面板与运行面板共用这份识别规则
  installTerminalLinks(terminal)

  terminal.onData((data) => options.onData(data))
  terminal.onResize(({ cols, rows }) => options.onResize(cols, rows))

  // 滚动位置即「是否跟随」：viewport 位于 bottom 之外时说明用户在翻历史
  let atBottom = true

  terminal.onScroll((viewportY) => {
    const bottom = terminal.buffer.active.baseY
    const nowAtBottom = viewportY >= bottom

    if (nowAtBottom === atBottom) return

    atBottom = nowAtBottom

    if (nowAtBottom) options.onScrolledToBottom?.()
    else options.onScrolledUp?.()
  })

  // 首次 fit 必须等容器有尺寸；用微任务避开挂载当帧的 0×0
  queueMicrotask(() => {
    try {
      fit.fit()
    } catch (error) { // 容器尚不可见时 fit 会抛错，等下一次 ResizeObserver 回调即可
      console.error('[dsh-ide] 终端首次适配失败:', error)
    }
  })

  return {
    write(data: string, onRendered?: () => void) {
      terminal.write(data, onRendered)
    },
    clear() {
      // 不能用 terminal.clear()：它只清可见区域，光标列位置与滚动历史都保留，
      // 于是「清屏后重新写入」会从上一行的列偏移开始（上一行 55 个字符，新内容就缩进 55 列）。
      // 用标准序列重置 SGR、光标归位、清屏并清掉滚动历史。
      terminal.write('\x1b[0m\x1b[H\x1b[2J\x1b[3J')
    },
    fit() {
      try {
        fit.fit()
      } catch (error) { // 同上的可见性竞态，不阻断输入输出
        console.error('[dsh-ide] 终端适配失败:', error)
      }

      return { cols: terminal.cols, rows: terminal.rows }
    },
    focus() {
      terminal.focus()
    },
    setFontSize(size: number) {
      terminal.options.fontSize = size

      try {
        fit.fit()
      } catch (error) { // 容器不可见时无法计算字符度量，等下一次尺寸回调
        console.error('[dsh-ide] 终端字号更新后适配失败:', error)
      }
    },
    scrollToBottom() {
      terminal.scrollToBottom()
    },
    getSelection() {
      return terminal.getSelection()
    },
    selectAll() {
      terminal.selectAll()
    },
    destroy() {
      terminal.dispose()
    },
  }
}

/** chunk 的默认导出。 */
const module: TerminalKernelModule = { create }

export default module
