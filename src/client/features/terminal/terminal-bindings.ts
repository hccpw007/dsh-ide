/**
 * 终端面板的本地状态辅助。
 *
 * 面板本身只关心交互与挂载，这里负责与呈现无关的两件事：会话级终端绑定的读写与
 * IDEA 风格的默认页签名。终端配色移到 `common/terminal-theme`，与运行面板的只读
 * 输出共用同一份色板。
 */
import { safeSetItem } from '../../../common/storage-maintenance'

/** 绑定关系存储前缀：按会话隔离，换项目不会串终端。 */
const STORAGE_PREFIX = 'dsh-ide.terminal.v1.'

/** 默认页签名：第一个终端与 IDEA 一样叫 Local。 */
const DEFAULT_TITLE = 'Local'

/**
 * 读取本会话保存的终端 id 列表。
 * @param sessionId 会话 id
 * @returns 终端 id 列表
 */
export function loadBindings(sessionId: string): string[] {
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${sessionId}`)
    const parsed: unknown = raw === null ? [] : JSON.parse(raw)

    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch (error) { // 存储损坏时从空列表开始，不影响新建终端
    console.error('[dsh-ide] 读取终端绑定失败:', error)

    return []
  }
}

/**
 * 保存本会话的终端 id 列表。
 * @param sessionId 会话 id
 * @param ids 终端 id
 */
export function saveBindings(sessionId: string, ids: string[]): void {
  safeSetItem(`${STORAGE_PREFIX}${sessionId}`, JSON.stringify(ids))
}

/**
 * 生成新终端的页签名。
 *
 * 与 IDEA 一致：先占 Local，再按序号补 Local 2、Local 3；用户手工改过的名字
 * 不参与编号，因此关闭中间的终端后新建也不会与现有页签重名。
 * @param existing 当前已存在的页签名
 * @returns 未被占用的默认页签名
 */
export function nextTerminalTitle(existing: readonly string[]): string {
  const used = new Set(existing)
  if (!used.has(DEFAULT_TITLE)) return DEFAULT_TITLE

  let index = 2
  while (used.has(`${DEFAULT_TITLE} ${String(index)}`)) index += 1

  return `${DEFAULT_TITLE} ${String(index)}`
}
