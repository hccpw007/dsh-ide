/**
 * 终端配色的主题读取。
 *
 * 终端面板与运行面板的输出都由 xterm 渲染，必须拿同一份色板：两处各读一套令牌
 * 迟早会出现同一段日志在两个面板里颜色不同。
 *
 * 色板变量定义在工作台根节点（`.dsh-ide-root`）上，从 `document.documentElement`
 * 取不到，因此必须从工作台内部的挂载点读计算样式。
 */

/** 终端主题：全部取自宿主主题令牌，跟随明暗切换。 */
export interface TerminalTheme {
  background: string
  foreground: string
  cursor: string
  selectionBackground: string
  /** ANSI 16 色；键名与 xterm 的 ITheme 一致，缺失的键由 xterm 默认色板补齐。 */
  ansi?: Record<string, string>
}

/**
 * xterm ANSI 色板对应的主题变量。
 *
 * 变量定义在工作台根节点上，取值按 IDEA 终端配色维护；键名必须与 xterm 的
 * ITheme 字段一致，才能被终端内核直接合并进主题。
 */
const ANSI_TOKENS: Readonly<Record<string, string>> = {
  black: '--ide-term-black',
  red: '--ide-term-red',
  green: '--ide-term-green',
  yellow: '--ide-term-yellow',
  blue: '--ide-term-blue',
  magenta: '--ide-term-magenta',
  cyan: '--ide-term-cyan',
  white: '--ide-term-white',
  brightBlack: '--ide-term-bright-black',
  brightRed: '--ide-term-bright-red',
  brightGreen: '--ide-term-bright-green',
  brightYellow: '--ide-term-bright-yellow',
  brightBlue: '--ide-term-bright-blue',
  brightMagenta: '--ide-term-bright-magenta',
  brightCyan: '--ide-term-bright-cyan',
  brightWhite: '--ide-term-bright-white',
}

/**
 * 从宿主主题令牌读取终端主题。
 *
 * 必须在工作台根节点内部取计算样式：ANSI 色板与选区色定义在 `.dsh-ide-root` 上，
 * 从 `document.documentElement` 读不到，终端会退回 xterm 自己的深色色板。
 * @param element 终端挂载点（位于工作台根节点内）
 * @returns xterm 主题
 */
export function readTerminalTheme(element: HTMLElement): TerminalTheme {
  const style = getComputedStyle(element)
  const read = (name: string, fallback: string): string => style.getPropertyValue(name).trim() || fallback

  const ansi: Record<string, string> = {}
  for (const [key, token] of Object.entries(ANSI_TOKENS)) {
    const value = read(token, '')
    if (value !== '') ansi[key] = value
  }

  return {
    background: read('--dsw-alias-bg-base', '#1e1f22'),
    foreground: read('--dsw-alias-label-primary', '#bcbec4'),
    cursor: read('--ide-caret', '#bcbec4'),
    selectionBackground: read('--ide-selection-bg', '#29417f'),
    ansi,
  }
}
