/**
 * Log 页签多选提交的选区、文件合并与区间差异边界。
 *
 * 多选只改变右侧展示：文件列表是所有选中提交相对各自父提交的变更并集，
 * 同一路径合并为一条（增删行数累加、状态取最新一次修改）；查看差异时按
 * 选区首尾的净差异比较。
 */
import type { GitCommit, GitCommitDetail } from './api'

/** 空树 hash：根提交没有父提交时作为区间起点，与 History 页签一致。 */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** 提交内单个文件的统计与状态，与提交详情里的文件同形。 */
export type CommitFileChange = GitCommitDetail['files'][number]

/** Log 页签的提交选区。 */
export interface CommitSelection {
  /** Shift 连续选区的锚点 hash；普通点击时就是被点的那一行。 */
  anchor: string
  /** 选中的提交，按选区形成时的列表显示顺序排列。 */
  commits: GitCommit[]
}

/**
 * 计算 Shift+点击后的连续选区。
 * @param visible 当前显示的提交
 * @param selection 现有选区
 * @param targetHash 点击的提交 hash
 * @returns 新选区；锚点已不在当前列表里时退回只选点击行
 */
export function extendSelection(
  visible: GitCommit[],
  selection: CommitSelection | null,
  targetHash: string,
): CommitSelection {
  const targetIndex = visible.findIndex((commit) => commit.hash === targetHash)
  const target = targetIndex === -1 ? undefined : visible[targetIndex]

  // 点击的行必然来自当前列表；列表刚切换导致找不到时保持原选区
  if (target === undefined) return selection ?? { anchor: targetHash, commits: [] }

  const anchorIndex = selection === null ? -1 : visible.findIndex((commit) => commit.hash === selection.anchor)

  // 还没有选区或锚点已被过滤掉时，无从推算连续范围，按普通点击处理
  if (selection === null || anchorIndex === -1) return { anchor: targetHash, commits: [target] }

  const start = Math.min(anchorIndex, targetIndex)
  const end = Math.max(anchorIndex, targetIndex)

  return { anchor: selection.anchor, commits: visible.slice(start, end + 1) }
}

/**
 * 把选区里的提交按提交历史的新→旧顺序排列。
 *
 * 选区数组本身按点击时的显示顺序保存；切换升序展示后显示顺序反转，直接拿它算
 * 首尾会把区间方向弄反。以不随排序变化的提交历史为准。
 * @param selection 选区里的提交
 * @param history 当前提交历史（新→旧）
 * @returns 新→旧排列的选中提交
 */
export function orderNewestFirst(selection: GitCommit[], history: GitCommit[]): GitCommit[] {
  const order = new Map(history.map((commit, index) => [commit.hash, index]))

  // 已不在当前历史里的提交排到最后（按最旧处理），避免整段选区消失
  return [...selection].sort((left, right) => {
    const leftIndex = order.get(left.hash) ?? history.length
    const rightIndex = order.get(right.hash) ?? history.length

    return leftIndex - rightIndex
  })
}

/**
 * 合并多个提交的逐文件统计。
 * @param groups 每个提交 hash 对应的逐文件统计
 * @param newestFirst 选中提交 hash，按新→旧排列
 * @returns 每个路径一条：增删行数累加，状态取最新一次修改
 */
export function mergeSelectedFiles(
  groups: ReadonlyMap<string, readonly CommitFileChange[]>,
  newestFirst: readonly string[],
): CommitFileChange[] {
  const merged = new Map<string, CommitFileChange>()

  for (const hash of newestFirst) {
    const files = groups.get(hash) ?? []

    for (const file of files) {
      const existing = merged.get(file.path)

      // 新→旧遍历：先见到的就是最新一次修改，状态以它为准；增删行数仍逐提交累加
      if (existing === undefined) {
        merged.set(file.path, { ...file })
      } else {
        existing.added += file.added
        existing.removed += file.removed
      }
    }
  }

  return [...merged.values()]
}

/**
 * 选中提交的首尾区间：从最旧选中提交的父提交（根提交取空树）到最新选中提交。
 * @param newestFirst 选中的提交，按新→旧排列
 * @returns 差异两端 hash；没有选中提交时为 null
 */
export function selectionRange(newestFirst: readonly GitCommit[]): { from: string; to: string } | null {
  const newest = newestFirst[0]
  const oldest = newestFirst[newestFirst.length - 1]

  if (newest === undefined || oldest === undefined) return null

  return { from: oldest.parents[0] ?? EMPTY_TREE, to: newest.hash }
}
