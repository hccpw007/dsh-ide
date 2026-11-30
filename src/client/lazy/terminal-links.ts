/**
 * 终端输出的链接识别与打开。
 *
 * xterm 只按字符渲染，不会把输出里的纯文本地址变成可点击链接，需要自己注册
 * 链接提供器。终端面板与运行面板共用同一个内核，因此识别规则只有这一份——
 * 不会出现「同一个 URL 在运行面板能点、在终端里不能点」。
 *
 * 只认 http(s)：终端输出由任意命令产生，放开其它协议等于允许 `javascript:`
 * 之类的地址在宿主页面里执行代码。
 */
import type { IBufferLine, ILink, Terminal } from '@xterm/xterm'

/** URL 候选片段：从 http(s):// 起，到空白或包裹符为止。 */
const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/g

/** 句末标点：紧跟在地址后面时属于正文，不属于地址。 */
const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', "'", '"', '。', '，', '；', '：', '！', '？', '、'])

/** 配对包裹符：地址里的括号成对出现时保留，多出来的那个属于正文。 */
const BRACKET_PAIRS = new Map([
  [')', '('],
  [']', '['],
  ['}', '{'],
  ['）', '（'],
  ['】', '【'],
  ['」', '「'],
  ['』', '『'],
  ['》', '《'],
])

/** 缓冲区里的一个逻辑行：折行的续行已经拼回同一行，便于识别被折开的 URL。 */
interface LogicalLine {
  /** 合并后的整行文本。 */
  text: string
  /** 每个字符在缓冲区里的位置（1-based 行列），与 text 的下标一一对应。 */
  positions: Array<{ x: number; y: number }>
}

/**
 * 把一行物理行里的字符追加到逻辑行。
 *
 * 不能用 `translateToString()` 的下标当列号：一个中文字符占两列却只算一个字符，
 * 有中文前缀时链接范围会错位。逐格读取才能同时拿到字符与其真实列位置。
 * @param line 物理行
 * @param y 该行的 1-based 行号
 * @param text 目标字符数组
 * @param positions 目标位置数组
 */
function appendLine(line: IBufferLine, y: number, text: string[], positions: LogicalLine['positions']): void {
  for (let x = 0; x < line.length; x += 1) {
    const cell = line.getCell(x)
    if (cell === undefined) break

    // 宽字符的续格不产出字符：字形已随前一格写入，跳过避免重复
    if (cell.getWidth() === 0) continue

    const chars = cell.getChars()

    // 一个单元格也可能承载多个码点（组合 emoji），逐码点记录同一位置
    for (let offset = 0; offset < chars.length; offset += 1) {
      text.push(chars[offset])
      positions.push({ x: x + 1, y })
    }
  }
}

/**
 * 读取鼠标所在位置对应的完整逻辑行。
 *
 * 终端按列宽折行，长 URL 会被切到下一行；只读当前物理行会把地址截成两段，
 * 两段都不可打开。因此向上找到逻辑行起点、向下收集续行。
 * @param terminal 终端实例
 * @param row 鼠标所在行的 1-based 行号
 * @returns 逻辑行；行已不在缓冲区里时返回 null
 */
function readLogicalLine(terminal: Terminal, row: number): LogicalLine | null {
  const buffer = terminal.buffer.active
  let first = row - 1

  // row 可能落在折行的续行上：当前行标记为续行时继续上移，直到逻辑行起点
  while (first > 0 && buffer.getLine(first)?.isWrapped === true) first -= 1

  const text: string[] = []
  const positions: LogicalLine['positions'] = []
  let index = first

  for (;;) {
    const line = buffer.getLine(index)
    if (line === undefined) break

    appendLine(line, index + 1, text, positions)

    const next = buffer.getLine(index + 1)
    if (next === undefined || !next.isWrapped) break

    index += 1
  }

  return text.length === 0 ? null : { text: text.join(''), positions }
}

/**
 * 把字符偏移换算成缓冲区位置。
 * @param line 逻辑行
 * @param offset 字符偏移
 * @returns 1-based 行列；偏移越界时停在最后一个字符之后
 */
function positionAt(line: LogicalLine, offset: number): { x: number; y: number } {
  const position = line.positions[offset]
  if (position !== undefined) return position

  const last = line.positions[line.positions.length - 1]

  return last === undefined ? { x: 1, y: 1 } : { x: last.x + 1, y: last.y }
}

/**
 * 统计字符出现次数。
 * @param text 文本
 * @param char 目标字符
 * @returns 出现次数
 */
function countChar(text: string, char: string): number {
  let count = 0

  for (const item of text) {
    if (item === char) count += 1
  }

  return count
}

/**
 * 去掉地址末尾的句读符号。
 *
 * 命令输出常写成「见 http://a.b/c。」或「(http://a.b)」，按空白切分会把句号、
 * 右括号一起算进地址，打开后得到 404。
 * @param raw 正则匹配到的原始片段
 * @returns 去掉尾随标点后的地址
 */
function trimUrlEnd(raw: string): string {
  let end = raw.length

  while (end > 0) {
    const char = raw[end - 1]

    // 句末标点一律视为正文
    if (TRAILING_PUNCTUATION.has(char)) {
      end -= 1
      continue
    }

    const opening = BRACKET_PAIRS.get(char)
    if (opening === undefined) break

    // 只有闭合符多于开启符时才裁：地址自身可以带成对括号
    const body = raw.slice(0, end)
    if (countChar(body, char) <= countChar(body, opening)) break

    end -= 1
  }

  return raw.slice(0, end)
}

/**
 * 在系统浏览器里打开链接。
 *
 * Web GUI 下 `window.open` 打开浏览器新标签页；桌面版由宿主主进程接管
 * window-open 并转交系统默认浏览器。`noopener` 会让 `window.open` 返回 null
 * （规范行为），因此不能用返回值判断是否成功。
 * @param url 已校验为 http(s) 的地址
 */
function openExternalUrl(url: string): void {
  try {
    window.open(url, '_blank', 'noopener,noreferrer')
  } catch (error) { // 极少数环境（沙箱、弹窗策略）直接抛错，日志留痕
    console.error('[dsh-ide] 打开终端链接失败:', error)
  }
}

/**
 * 为终端注册链接识别与打开。
 * @param terminal 终端实例
 */
export function installTerminalLinks(terminal: Terminal): void {
  terminal.registerLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      const line = readLogicalLine(terminal, bufferLineNumber)

      if (line === null) {
        callback(undefined)
        return
      }

      const links: ILink[] = []

      for (const match of line.text.matchAll(URL_PATTERN)) {
        const url = trimUrlEnd(match[0])

        // 裁掉尾部标点后可能只剩协议头，这种不是可打开的地址
        if (!/^https?:\/\/\S/.test(url)) continue

        links.push({
          text: url,
          range: {
            start: positionAt(line, match.index),
            end: positionAt(line, match.index + url.length),
          },
          activate: (event) => {
            // 拖动选择文本后的 mouseup 也会落到这里；有选中内容时不打开，避免误跳
            if (event.button !== 0 || terminal.hasSelection()) return

            openExternalUrl(url)
          },
        })
      }

      callback(links.length > 0 ? links : undefined)
    },
  })

  // OSC 8 显式链接同样交给系统浏览器：xterm 的默认处理会先弹确认框，
  // 与「点击直接打开」的期望不一致
  terminal.options.linkHandler = {
    activate: (event, uri) => {
      if (event.button !== 0 || !/^https?:\/\//i.test(uri)) return

      openExternalUrl(uri)
    },
  }
}
