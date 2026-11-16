/**
 * .gitignore 变更后的索引校正。
 *
 * 用户取消忽略有两条路：右键菜单的「(unignore)」，以及直接编辑 .gitignore 把规则
 * 删掉。前者在项目树里就地处理，后者只能靠对比前后两份规则发现「哪些路径本该重新
 * 跟踪」——规则删了而索引没动，文件会仍然停留在未跟踪状态，看上去像删除规则没生效。
 *
 * 只处理不含通配符的字面路径规则。含 `*`、`?`、`[` 的规则要判断某个具体路径是否
 * 仍然命中，需要完整的 glob 语义；猜错会误改索引，比漏管更糟，因此一律跳过。
 */
import { apiGet } from '../../../common/api'

import { forceStage } from './api'

/** 一行字面路径规则。 */
export interface SimpleRule {
  /** 规则路径，相对仓库根，已去掉锚定用的前导 `/` 与目录用的尾 `/`。 */
  path: string
  /** 规则是否只匹配目录。 */
  directory: boolean
  /** 规则是否锚定到仓库根；未锚定的规则在任意层级都匹配同名路径。 */
  anchored: boolean
}

/**
 * 判断规则路径里是否有通配符。
 * @param rule 规则路径
 * @returns 含通配符返回 true
 */
function hasGlob(rule: string): boolean {
  return /[*?[\]]/u.test(rule)
}

/**
 * 解析 .gitignore 文本里的字面路径规则。
 *
 * 跳过注释、空行、反包含（`!`）与通配规则：它们不代表「忽略某个具体路径」。
 * @param text .gitignore 内容
 * @returns 字面路径规则
 */
export function parseSimpleRules(text: string): SimpleRule[] {
  const rules: SimpleRule[] = []

  for (const line of text.split('\n')) {
    const trimmed = line.trim()

    // 注释与空行不代表任何路径，反包含是「不忽略」规则
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('!')) continue

    const directory = trimmed.endsWith('/')
    // 按 gitignore 的规则：前导 `/` 或路径中间出现 `/` 都表示锚定到仓库根，
    // 只有单纯的文件名才会在任意层级匹配同名路径
    const anchored = trimmed.startsWith('/') || trimmed.slice(0, -1).includes('/')
    const path = trimmed.replace(/^\/+/u, '').replace(/\/+$/u, '')

    // 空路径（只写了 `/`）、通配规则与 `..` 越界路径都不参与
    if (path === '' || hasGlob(path) || path.split('/').includes('..')) continue

    rules.push({ path, directory, anchored })
  }

  return rules
}

/**
 * 判断一条规则是否覆盖某个路径。
 *
 * 目录规则覆盖自身与全部子路径（git 忽略目录等于忽略其中所有内容），文件规则只覆盖
 * 自身。未锚定的规则在任意层级匹配，按各层前缀逐一比较。
 * @param path 相对仓库根的路径
 * @param rule 规则
 * @returns 仍被覆盖返回 true
 */
function ruleCovers(path: string, rule: SimpleRule): boolean {
  const segments = path.split('/')
  // 锚定规则只有一种命中形态；未锚定规则在每一层都可能命中同名路径
  const candidates = rule.anchored
    ? [rule.path]
    : segments.map((_segment, index) => [...segments.slice(0, index), rule.path].join('/'))

  return candidates.some((candidate) => path === candidate || (rule.directory && path.startsWith(`${candidate}/`)))
}

/**
 * 找出「原本被忽略、改完之后不再被任何规则覆盖」的路径。
 * @param previous 改动前的 .gitignore 内容
 * @param next 改动后的 .gitignore 内容
 * @returns 应当恢复跟踪的路径
 */
export function unignoredPaths(previous: string, next: string): string[] {
  const remaining = parseSimpleRules(next)
  const result: string[] = []

  for (const rule of parseSimpleRules(previous)) {
    // 新规则里仍有规则覆盖它：这一条不算被取消，跳过
    if (remaining.some((candidate) => ruleCovers(rule.path, candidate))) continue

    if (!result.includes(rule.path)) result.push(rule.path)
  }

  return result
}

/**
 * 判断路径在工作区里是否还存在。
 *
 * `git add` 对不存在的 pathspec 会直接失败，而 .gitignore 里的规则常常指向已经删掉
 * 的目录。「规则还在、目标没了」是常规情况，先探一次存在性，避免把它记成错误。
 * @param root 工作区根
 * @param path 相对路径
 * @returns 存在返回 true；探测本身失败时按存在处理，交给 add 去报真实错误
 */
async function pathExists(root: string, path: string): Promise<boolean> {
  const result = await apiGet<{ type: string }>('/fs/stat', { root, path })

  if (result.ok) return true

  // 只有明确的「不存在」才算常规情况，其余故障仍交给后续 add 暴露
  return result.error.code !== 'NOT_FOUND'
}

/**
 * .gitignore 改动后把不再被忽略的路径放回索引。
 *
 * 逐条执行而不是一次性传整批：`git add` 只要有一个 pathspec 不存在就整批失败，
 * 一条失效的旧规则会让其余本该恢复跟踪的路径全都恢复不了。单条失败只记日志——
 * 用户改的是 .gitignore，不该被某个已失效的规则打断保存流程。
 * @param root 工作区根
 * @param previous 改动前的 .gitignore 内容
 * @param next 改动后的 .gitignore 内容
 * @returns 是否至少成功改动过一条路径的跟踪状态
 */
export async function restoreTrackingAfterGitignoreEdit(
  root: string,
  previous: string,
  next: string,
): Promise<boolean> {
  const paths = unignoredPaths(previous, next)
  let changed = false

  for (const path of paths) {
    // 目标已被删除：规则删掉即可，没有可恢复跟踪的内容
    if (!(await pathExists(root, path))) continue

    const result = await forceStage(root, [path])

    if (result.ok) {
      changed = true

      continue
    }

    // 索引恢复失败不能吞掉：规则已改、跟踪状态没跟上，用户会以为删除规则没生效
    console.error('[dsh-ide] 恢复 .gitignore 取消忽略的路径失败:', path, result.error.message)
  }

  return changed
}
