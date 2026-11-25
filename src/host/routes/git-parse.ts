/**
 * Git 文本输出的解析工具。
 *
 * Git 的输出是文本协议：`status --porcelain=v1 -z` 用 NUL 分隔记录，`log` 用
 * `\x1f` / `\x1e` 分隔字段与记录。把解析集中在这里，方法表只关心调用与结果形状。
 */
import { isSystemFile } from '../../common/system-files'
import { GitError, assertRef } from '../services/git-service'

/** 工作区中的一个变更。 */
export interface StatusItem {
  /** 相对仓库根的路径。 */
  path: string
  /** 索引区状态字母。 */
  indexStatus: string
  /** 工作区状态字母。 */
  worktreeStatus: string
  /** 重命名/复制前的路径；没有时为 undefined。 */
  originalPath?: string
}

/** 分组后的仓库状态。 */
export interface ParsedStatus {
  /** 已暂存。 */
  staged: StatusItem[]
  /** 未暂存。 */
  unstaged: StatusItem[]
  /** 未跟踪。 */
  untracked: StatusItem[]
  /** 冲突。 */
  conflicted: StatusItem[]
  /**
   * 上游分支与领先/落后数量；只在命令带 `--branch` 时才有值。
   *
   * 客户端需要它判断「远端是否多了提交」：只比对变更列表时，外部 `git fetch`
   * 之后一切都没变，界面就收不到任何提示，同步箭头会停在旧结论上。
   */
  upstream?: UpstreamTrack
}

/** 当前分支的跟踪目标与偏离数量。 */
export interface UpstreamTrack {
  /** 上游短名，形如 `origin/main`；没有配置上游时为空串。 */
  upstream: string
  /** 领先上游的提交数。 */
  ahead: number
  /** 落后上游的提交数。 */
  behind: number
  /** 上游分支已被删除（`[gone]`）。 */
  gone: boolean
}

/** 提交条目。 */
export interface CommitEntry {
  /** 完整 hash。 */
  hash: string
  /** 短 hash。 */
  shortHash: string
  /** 作者名。 */
  author: string
  /** 作者邮箱。 */
  email: string
  /** ISO 8601 时间。 */
  date: string
  /** 父提交。 */
  parents: string[]
  /** 引用标签（分支、远程分支、标签）。 */
  refs: string[]
  /** 标题。 */
  subject: string
}

/** 本地分支。 */
export interface LocalBranchEntry {
  /** 分支名。 */
  name: string
  /** 是否为当前检出分支。 */
  isHead: boolean
  /** 上游分支。 */
  upstream: string
  /** 领先上游的提交数。 */
  ahead: number
  /** 落后上游的提交数。 */
  behind: number
  /** 头提交短 hash。 */
  hash: string
  /** 头提交标题。 */
  subject: string
}

/** 远程分支或标签。 */
export interface RefEntry {
  /** 引用短名。 */
  name: string
  /** 指向的短 hash。 */
  hash: string
  /** 指向提交的标题。 */
  subject: string
}

/**
 * 读取请求体里的路径数组。
 * @param body 请求体
 * @returns 校验后的路径列表
 */
export function readPaths(body: Record<string, unknown>): string[] {
  const raw = body.paths
  if (!Array.isArray(raw) || raw.length === 0) throw new GitError('GIT_FAILED', 'No file paths were provided')

  return raw.map((item) => assertRef(String(item), 'Path'))
}

/**
 * 判断一次冲突记录。
 *
 * 冲突的判定看索引区与工作区的组合，而不是单个字母：`DD`（双方都删）、`AU`、
 * `UD` 等都算冲突。
 * @param indexStatus 索引区状态
 * @param worktreeStatus 工作区状态
 * @returns 是否冲突
 */
function isConflict(indexStatus: string, worktreeStatus: string): boolean {
  return (
    indexStatus === 'U' ||
    worktreeStatus === 'U' ||
    (indexStatus === 'A' && worktreeStatus === 'A') ||
    (indexStatus === 'D' && worktreeStatus === 'D')
  )
}

/**
 * 解析 `## ` 分支头行里的上游信息。
 *
 * 格式：`## uat...origin/uat [ahead 2, behind 1]`；无上游时是 `## main`，
 * 刚建库时是 `## No commits yet on main`，游离 HEAD 是 `## HEAD (no branch)`。
 * 分支名不在这里返回：`status` 已有 `rev-parse --abbrev-ref HEAD` 的结论，
 * 两处各算一次会在游离 HEAD 与初始仓库上给出不一致的名字。
 * @param line 头行
 * @returns 上游信息；头行无法识别时返回 null
 */
function parseStatusBranch(line: string): UpstreamTrack | null {
  if (!line.startsWith('## ')) return null

  const rest = line.slice(3)
  // 方括号只在上游可比较时出现：`## main...origin/main [ahead 2]`
  const [names = '', ...trackParts] = rest.split(' [')
  const track = trackParts.length === 0 ? '' : trackParts[0].replace(/\]$/u, '')
  // 三方点只在配置了上游时出现；左侧是本地分支名，右侧是上游短名
  const triple = names.split('...')

  return {
    upstream: triple.length > 1 ? (triple[1] ?? '') : '',
    ahead: readTrack(track, 'ahead'),
    behind: readTrack(track, 'behind'),
    gone: track.includes('gone'),
  }
}

/**
 * 解析 `git status --porcelain=v1 -z` 的输出。
 * @param text 标准输出
 * @returns 四组变更；带 `--branch` 时还有上游偏离信息
 */
export function parseStatus(text: string): ParsedStatus {
  const parts = text.split('\0')
  const result: ParsedStatus = { staged: [], unstaged: [], untracked: [], conflicted: [] }

  for (let index = 0; index < parts.length; index += 1) {
    const record = parts[index]
    if (record === undefined || record.length < 4) continue

    // 头行以 `## ` 开头，与变更记录同样以 NUL 分隔；它给出上游领先/落后数量
    if (record.startsWith('## ')) {
      const upstream = parseStatusBranch(record)

      if (upstream !== null) result.upstream = upstream

      continue
    }

    const indexStatus = record[0] ?? ' '
    const worktreeStatus = record[1] ?? ' '
    const path = record.slice(3)
    const item: StatusItem = { path, indexStatus, worktreeStatus }

    // 重命名/复制记录把源路径放在紧随其后的那条记录里
    if (indexStatus === 'R' || indexStatus === 'C') {
      const original = parts[index + 1]
      if (original !== undefined) item.originalPath = original
      index += 1
    }

    if (isConflict(indexStatus, worktreeStatus)) {
      result.conflicted.push(item)

      continue
    }

    if (indexStatus === '?') {
      result.untracked.push(item)

      continue
    }

    if (indexStatus !== ' ') result.staged.push(item)
    if (worktreeStatus !== ' ') result.unstaged.push(item)
  }

  return result
}

/**
 * 去掉状态里的系统文件条目。
 *
 * 已提交过 `.DS_Store` 的仓库同样适用：用户要的是「不管什么项目、仓库有没有规则都
 * 默认忽略」，因此四组变更一律过滤，而不是只过滤未跟踪那组。
 * @param status 解析后的状态
 * @returns 过滤后的状态；上游偏离信息原样保留
 */
export function withoutSystemFiles(status: ParsedStatus): ParsedStatus {
  const keep = (items: StatusItem[]): StatusItem[] => items.filter((item) => !isSystemFile(item.path))

  return {
    staged: keep(status.staged),
    unstaged: keep(status.unstaged),
    untracked: keep(status.untracked),
    conflicted: keep(status.conflicted),
    ...(status.upstream === undefined ? {} : { upstream: status.upstream }),
  }
}

/**
 * 解析单条 `log` 记录。
 * @param record `\x1f` 分隔的记录
 * @returns 提交信息
 */
export function parseCommit(record: string): CommitEntry {
  const fields = record.split('\x1f')

  return {
    hash: fields[0] ?? '',
    shortHash: fields[1] ?? '',
    author: fields[2] ?? '',
    email: fields[3] ?? '',
    date: fields[4] ?? '',
    parents: (fields[5] ?? '').split(' ').filter((item) => item !== ''),
    refs: normalizeRefs(fields[6] ?? ''),
    subject: fields[7] ?? '',
  }
}

/**
 * 把 `%D` 的引用描述转换成可展示的短名。
 *
 * `HEAD -> main` 拆成 `HEAD` 与 `main`：前者让提交行画黄色的 HEAD 书签，后者仍是
 * 本地分支（IDEA 的 Log 同样把 HEAD 与分支名当作两个引用分别着色）。其他符号引用
 * 取箭头右侧，`origin/HEAD` 这类别名与真正的 `origin/main` 重复，按 IDEA 的口径不显示。
 * @param raw `%D` 字段
 * @returns 引用短名列表，保持 git 给出的顺序并去重
 */
function normalizeRefs(raw: string): string[] {
  const names: string[] = []

  for (const item of raw.split(',')) {
    const name = item.trim()

    if (name === '') continue

    // 当前检出点的装饰：HEAD 与它指向的分支都要保留，前者画黄色书签
    if (name.startsWith('HEAD -> ')) {
      names.push('HEAD', name.slice('HEAD -> '.length))

      continue
    }

    if (name === 'HEAD') {
      names.push('HEAD')

      continue
    }

    if (name.startsWith('tag: ')) {
      names.push(name.slice('tag: '.length))

      continue
    }

    // 远端默认分支的别名（`origin/HEAD -> origin/main`）只保留真实分支
    const arrow = name.indexOf(' -> ')

    if (arrow >= 0) {
      names.push(name.slice(arrow + ' -> '.length))

      continue
    }

    if (name.endsWith('/HEAD')) continue

    names.push(name)
  }

  return [...new Set(names)]
}

/**
 * 解析 `git log` 的 `\x1f` / `\x1e` 分隔输出。
 * @param text 标准输出
 * @returns 提交列表
 */
export function parseLog(text: string): CommitEntry[] {
  return text
    .split('\x1e')
    .map((record) => record.trim())
    .filter((record) => record !== '')
    .map((record) => parseCommit(record))
}

/**
 * 解析 `--numstat` 的逐文件统计。
 * @param text 标准输出
 * @returns 文件列表；二进制文件的增删列是 `-`，按 0 处理
 */
export function parseNumstat(text: string): { path: string; added: number; removed: number }[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [added, removed, ...rest] = line.split('\t')

      return {
        path: rest.join('\t'),
        added: added === '-' ? 0 : Number(added) || 0,
        removed: removed === '-' ? 0 : Number(removed) || 0,
      }
    })
}

/** 提交内单个文件的增删统计与状态。 */
export interface FileStat {
  /** 相对仓库根的路径。 */
  path: string
  /** 新增行数。 */
  added: number
  /** 删除行数。 */
  removed: number
  /** 相对父提交的状态字母。 */
  status: string
}

/**
 * 把 name-status 的状态并进 numstat 的逐文件统计。
 *
 * `--numstat` 只给增删行数，拿不到新增与修改的区分，日志里的文件就分不出颜色；
 * 再跑一次 `--name-status` 才有状态。重命名与复制的统计路径是 `a/{old => new}b`
 * 压缩形式，与 name-status 的末段路径对不上，按修改处理——IDEA 里重命名同样显示
 * 为已修改色。
 * @param files numstat 的逐文件统计
 * @param statuses name-status 的路径与状态字母
 * @returns 带状态字母的统计
 */
export function mergeFileStatus(
  files: { path: string; added: number; removed: number }[],
  statuses: { path: string; status: string }[],
): FileStat[] {
  const byPath = new Map(statuses.map((entry) => [entry.path, entry.status]))

  return files.map((file) => ({ ...file, status: byPath.get(file.path) ?? 'M' }))
}

/**
 * 解析 `git diff --name-status` 输出。
 * @param text 每行「状态 \t 路径」的输出
 * @returns 文件的路径与状态字母
 */
export function parseNameStatus(text: string): { path: string; status: string }[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [status, ...rest] = line.split('\t')
      // 重命名与复制形如 `R100\t旧路径\t新路径`：只有末段是被推送的新路径
      const path = rest.length === 0 ? '' : (rest[rest.length - 1] ?? '')

      return { path, status: (status ?? '').slice(0, 1) }
    })
    .filter((entry) => entry.path !== '')
}

/**
 * ahead / behind 的提取模式。
 *
 * 每个分支都要读这两个字段，原来每次调用都重新构造正则；字面量模式提到模块级，
 * 分支多时省掉成百次重复编译。
 */
const TRACK_PATTERNS: Record<'ahead' | 'behind', RegExp> = {
  ahead: /ahead (\d+)/u,
  behind: /behind (\d+)/u,
}

/**
 * 从 `upstream:track` 文本里读出 ahead/behind 数字。
 * @param track 形如 `ahead 2, behind 1` 的文本
 * @param label 要取的字段
 * @returns 数字；不存在时为 0
 */
export function readTrack(track: string | undefined, label: 'ahead' | 'behind'): number {
  if (track === undefined) return 0

  const match = TRACK_PATTERNS[label].exec(track)

  return match === null ? 0 : Number(match[1])
}

/**
 * 解析本地分支列表。
 * @param text `for-each-ref` 输出
 * @returns 本地分支
 */
export function parseLocalBranches(text: string): LocalBranchEntry[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [name, head, upstream, track, hash, ...subject] = line.split('\x1f')

      return {
        name: name ?? '',
        isHead: head === '*',
        upstream: upstream ?? '',
        ahead: readTrack(track, 'ahead'),
        behind: readTrack(track, 'behind'),
        hash: hash ?? '',
        subject: subject.join(' '),
      }
    })
}

/**
 * 解析远程分支或标签列表。
 * @param text `for-each-ref` 输出
 * @param remote 是否按远程分支解析：此时跳过 `origin` 这种没有分支名段的裸引用与 `origin/HEAD` 符号引用
 * @returns 引用列表
 */
export function parseRefList(text: string, remote = false): RefEntry[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [name, hash, ...subject] = line.split('\x1f')

      return { name: name ?? '', hash: hash ?? '', subject: subject.join(' ') }
    })
    // 远程引用必须形如 `origin/main`：`origin` 这种没有分支名段的裸引用是手工
    // update-ref 留下的残留，既不能检出，在树里也只是一行没有名字的空行
    .filter((entry) => !remote || (entry.name.includes('/') && !entry.name.endsWith('/HEAD')))
}

/** 一个已配置远端。 */
export interface RemoteEntry {
  /** 远端名，如 `origin`。 */
  name: string
  /** 远端地址；同一远端配了多个地址时只取第一个。 */
  url: string
}

/**
 * 解析 `git remote -v` 的输出。
 *
 * 每行形如 `<name>\t<url> (fetch)`；同一远端会同时出现 fetch 与 push 两行（地址通常
 * 相同），配了多个地址时还会更多。界面上一个远端只占一行，因此按名字去重并保留先出现
 * 的地址——`git remote -v` 先输出 fetch，未单独配置 pushurl 时两者本就一致。
 * @param text 标准输出
 * @returns 按 git 输出顺序排列的远端列表
 */
export function parseRemotes(text: string): RemoteEntry[] {
  const remotes = new Map<string, RemoteEntry>()

  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue

    // 地址本身可能含空格（本地路径形式），因此从右侧切出 `(fetch)` / `(push)` 标记
    const match = /^(?<name>\S+)\t(?<url>.*) \((?:fetch|push)\)$/u.exec(trimmed)
    if (match?.groups === undefined) continue

    const name = match.groups.name ?? ''
    if (name === '' || remotes.has(name)) continue

    remotes.set(name, { name, url: match.groups.url ?? '' })
  }

  return [...remotes.values()]
}

/** 一条搁置记录。 */
export interface StashEntry {
  /** reflog 选择符，如 `stash@{0}`，同时是后续操作的定位串。 */
  selector: string
  /** reflog 标题，形如 `WIP on main: 3f139bb0 subject`。 */
  subject: string
  /** 相对时间，如 `2 hours ago`。 */
  date: string
  /** 搁置提交的完整 hash。 */
  hash: string
}

/**
 * 解析 `git stash list` 的输出。
 * @param text 每行一条记录的输出，字段以 `\x1f` 分隔
 * @returns 搁置记录列表，顺序与 `git stash list` 一致
 */
export function parseStashes(text: string): StashEntry[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [selector, subject, date, hash] = line.split('\x1f')

      return { selector: selector ?? '', subject: subject ?? '', date: date ?? '', hash: hash ?? '' }
    })
    .filter((entry) => entry.selector !== '')
}

/**
 * 解析 `git branch --contains` 的分支短名。
 * @param text 每行一个分支名的输出
 * @returns 分支名列表
 */
export function parseContainsBranches(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim().replace(/^\* /, ''))
    .filter((line) => line !== '' && line !== '(HEAD detached at HEAD)')
}
