/**
 * Git 只读方法：状态、文件差异、历史与分支。
 *
 * 只读命令全部允许非零退出码：`git diff` 有差异时退出码是 1，`rev-parse` 在非
 * 仓库目录会失败——这些都不是故障，由调用方按结果判断。
 */
import { bodyNumber, bodyString } from '../../common/http-body'
import {
  assertRef,
  blobExists,
  execGit,
  GitError,
  readBlobText,
  readWorktreeText,
  NETWORK_TIMEOUT,
} from '../services/git-service'

import {
  type FileStat,
  mergeFileStatus,
  parseCommit,
  parseContainsBranches,
  parseLocalBranches,
  parseLog,
  parseNameStatus,
  parseNumstat,
  parseRefList,
  parseRemotes,
  parseStashes,
  parseStatus,
  withoutSystemFiles,
} from './git-parse'

/** 差异文本的读取上限；超过它只展示大小，不在面板里塞几百 MB 的文本。 */
const MAX_DIFF_BYTES = 2 * 1024 * 1024

/** 批量读取逐提交文件统计的上限：Shift 跨很多页选择时不让一次请求拉起同样多的 git 进程。 */
const MAX_COMMIT_FILES_BATCH = 500

/** 批量读取逐提交文件统计的并发数：兼顾总耗时与宿主同时拉起的 git 进程数。 */
const COMMIT_FILES_CONCURRENCY = 6

/** 冲突标签里显示的对端提交号长度，与 `git log --abbrev=8` 一致。 */
const CONFLICT_LABEL_LENGTH = 8

/** 只读方法实现表。 */
export const READ_METHODS: Record<string, (repo: string, body: Record<string, unknown>) => Promise<unknown>> = {
  /** 工作区状态与当前分支。 */
  async status(repo) {
    const [branchResult, headResult, ignoredResult] = await Promise.all([
      execGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true }),
      execGit(repo, ['rev-parse', '--short=8', 'HEAD'], { allowFailure: true }),
      // --directory 让被忽略的目录只出现一行（如 node_modules/），不会把里面上万个文件铺开
      execGit(repo, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], {
        allowFailure: true,
      }),
    ])
    /**
     * 未跟踪文件逐个列举在大仓库里可能超过 16 MB 输出上限，直接让整个面板不可用。
     * 超限时退回按目录折叠（`--untracked-files=normal`）：少几行文件列表，
     * 但状态、分支与已跟踪改动都能正常显示。
     *
     * `--branch` 让输出首行带上游偏离：客户端拿它判断远端引用是否变过，
     * 否则外部 `git fetch` 拉回新提交后，界面里的一切看上去都没变，同步箭头不会更新。
     */
    const statusResult = await execGit(repo, [
      'status',
      '--porcelain=v1',
      '-z',
      '--branch',
      '--untracked-files=all',
    ]).catch(async (error: unknown) => {
      if (error instanceof GitError && error.code === 'GIT_OUTPUT_TOO_LARGE') {
        console.error('[dsh-ide] 未跟踪文件过多，退回按目录折叠:', repo)

        return execGit(repo, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=normal'])
      }

      throw error
    })

    const branch = branchResult.code === 0 ? branchResult.stdout.trim() : ''

    return {
      branch,
      headShort: headResult.code === 0 ? headResult.stdout.trim() : '',
      /**
       * 系统文件（`.DS_Store`、`._*`、`Thumbs.db`…）在软件层面无条件忽略。
       *
       * 已提交过 `.DS_Store` 的仓库同样适用：用户要的是「不管什么项目、仓库有没有规则
       * 都默认忽略」，因此四组变更一律过滤，而不是只过滤未跟踪那组。这样它们不会出现在
       * Local Changes，也不会让待提交标记与同步指纹亮起来；项目树一侧按同一份判定
       * （`common/system-files`）把它们当忽略项收起。
       */
      ...withoutSystemFiles(parseStatus(statusResult.stdout)),
      // 目录条目以 / 结尾，客户端据此做前缀匹配
      ignored: ignoredResult.stdout.split('\0').filter((path) => path !== ''),
    }
  },

  /**
   * 工作区文件差异：HEAD（或索引区）与工作区两侧的完整文本。
   *
   * 新增文件在 HEAD 里没有旧版本，右侧一律取工作区内容：索引区可能还是空的 blob
   * （先 add 空文件再写内容），拿它当右侧会让整个文件看起来「没有改动」。
   */
  async diffWorktree(repo, body) {
    const path = assertRef(bodyString(body, 'path'), 'Path')
    const staged = bodyString(body, 'staged') === 'true'
    const isNew = !(await blobExists(repo, 'HEAD', path))
    const left = isNew ? '' : await readBlobText(repo, 'HEAD', path)
    const right = isNew
      ? (await readWorktreeText(repo, path, MAX_DIFF_BYTES)).text
      : staged
        ? await readBlobText(repo, '', path)
        : (await readWorktreeText(repo, path, MAX_DIFF_BYTES)).text
    const bytes = Math.max(new TextEncoder().encode(left).byteLength, new TextEncoder().encode(right).byteLength)

    // 含 NUL 的文本几乎必然是二进制；直接交给客户端显示「不可比较」
    if (left.includes('\u0000') || right.includes('\u0000')) return { binary: true, bytes, left: '', right: '', isNew }

    return { binary: false, bytes, left, right, isNew }
  },

  /** 某个 ref 里某个文件的完整文本；编辑器差异标签使用。 */
  async showFileText(repo, body) {
    const hash = bodyString(body, 'hash')
    const path = bodyString(body, 'path')

    // 空路径表示整个提交，不存在「文件正文」；返回空串让差异渲染器走单侧空
    if (path === '') return { text: '' }

    return { text: await readBlobText(repo, hash === '' ? 'HEAD' : hash, path) }
  },

  /** 索引区里某个文件的完整文本（用于暂存差异的右侧）。 */
  async indexFileText(repo, body) {
    const path = assertRef(bodyString(body, 'path'), 'Path')

    return { text: await readBlobText(repo, '', path) }
  },

  /**
   * 某个引用与工作区之间的差异文件列表。
   *
   * 只比较已跟踪路径：未跟踪文件不属于任何引用，git diff 本身也不会列出它们，
   * 与 IDEA 的 Show Diff with Working Tree 一致。
   */
  async compareWorktree(repo, body) {
    const ref = assertRef(bodyString(body, 'ref'), 'Ref')
    const result = await execGit(repo, ['diff', '--name-status', ref], { allowFailure: true })

    return { files: parseNameStatus(result.stdout) }
  },

  /** 两个引用之间的差异文件列表；用于分支右键的 Compare with。 */
  async compareRefs(repo, body) {
    const left = assertRef(bodyString(body, 'left'), 'Left ref')
    const right = assertRef(bodyString(body, 'right'), 'Right ref')
    const result = await execGit(repo, ['diff', '--name-status', left, right], { allowFailure: true })

    return { files: parseNameStatus(result.stdout) }
  },

  /**
   * 单个文件在某个引用与工作区之间的两侧文本。
   *
   * 与 diffWorktree 的区别只在于基准可以换成任意引用，分支比较弹窗需要它。
   */
  async diffRef(repo, body) {
    const ref = assertRef(bodyString(body, 'ref'), 'Ref')
    const path = assertRef(bodyString(body, 'path'), 'Path')
    const isNew = !(await blobExists(repo, ref, path))
    const left = isNew ? '' : await readBlobText(repo, ref, path)
    // 删除的分支文件在工作区里已经不存在，右侧自然为空
    const right = (await readWorktreeText(repo, path, MAX_DIFF_BYTES)).text
    const bytes = Math.max(new TextEncoder().encode(left).byteLength, new TextEncoder().encode(right).byteLength)

    // 含 NUL 的文本几乎必然是二进制；直接交给客户端显示「不可比较」
    if (left.includes('\u0000') || right.includes('\u0000')) return { binary: true, bytes, left: '', right: '', isNew }

    return { binary: false, bytes, left, right, isNew }
  },

  /**
   * 冲突上下文：双方名称、进行中的合并类操作与冲突文件清单。
   *
   * 「我方」永远是当前分支，「对方」是正在被合进来的提交：合并取 MERGE_HEAD，
   * 变基取 REBASE_HEAD，cherry-pick 取 CHERRY_PICK_HEAD。界面上要显示这两个名字
   * （`Yours (test)` / `Theirs (62da890e)`），用户才知道自己在和谁合并。
   */
  async conflictInfo(repo) {
    const [statusResult, branchResult, mergeResult, rebaseResult, pickResult, stagesResult] = await Promise.all([
      execGit(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=no'], { allowFailure: true }),
      execGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true }),
      execGit(repo, ['rev-parse', '--verify', 'MERGE_HEAD'], { allowFailure: true }),
      execGit(repo, ['rev-parse', '--verify', 'REBASE_HEAD'], { allowFailure: true }),
      execGit(repo, ['rev-parse', '--verify', 'CHERRY_PICK_HEAD'], { allowFailure: true }),
      // 一次拿到所有未合并条目：逐个文件跑 cat-file 会让大冲突集打开窗口时卡住
      execGit(repo, ['ls-files', '-u', '-z'], { allowFailure: true }),
    ])
    const branch = branchResult.code === 0 ? branchResult.stdout.trim() : ''
    const mergeHead = mergeResult.code === 0 ? mergeResult.stdout.trim() : ''
    const rebaseHead = rebaseResult.code === 0 ? rebaseResult.stdout.trim() : ''
    const pickHead = pickResult.code === 0 ? pickResult.stdout.trim() : ''
    const operation = mergeHead !== '' ? 'merge' : rebaseHead !== '' ? 'rebase' : pickHead !== '' ? 'cherry-pick' : 'none'
    const theirsHash = mergeHead !== '' ? mergeHead : rebaseHead !== '' ? rebaseHead : pickHead
    const stages = parseConflictStages(stagesResult.stdout)
    const files = parseStatus(statusResult.stdout).conflicted.map((item) => ({
      path: item.path,
      oursStatus: conflictSideStatus(stages.get(item.path), '2'),
      theirsStatus: conflictSideStatus(stages.get(item.path), '3'),
    }))

    return {
      // 游离 HEAD 上没有分支名，按 git 自己的叫法显示 HEAD
      ours: branch === '' || branch === 'HEAD' ? 'HEAD' : branch,
      theirs: theirsHash === '' ? '' : theirsHash.slice(0, CONFLICT_LABEL_LENGTH),
      theirsHash,
      operation,
      files,
    }
  },

  /**
   * 一个冲突文件的三方内容与工作区现状。
   *
   * 三栏合并窗口需要完整的「基线 / 我方 / 对方」文本：没有基线就无法判断哪几行是
   * 真正的冲突，只能把两侧整块并列。工作区文本保留 Git 写入的冲突标记，是未解决
   * 冲突块的原始结构来源。
   */
  async conflictVersions(repo, body) {
    const path = assertRef(bodyString(body, 'path'), 'Path')
    const [base, ours, theirs, worktree] = await Promise.all([
      readStageText(repo, '1', path),
      readStageText(repo, '2', path),
      readStageText(repo, '3', path),
      readWorktreeText(repo, path, MAX_DIFF_BYTES),
    ])
    const binary = [base, ours, theirs, worktree.text].some((text) => text.includes('\u0000'))

    return { base, ours, theirs, worktree: worktree.text, binary, bytes: worktree.bytes }
  },

  /** 提交历史。 */
  async log(repo, body) {
    const limit = Math.min(Math.max(bodyNumber(body, 'limit') ?? 200, 1), 500)
    const skip = Math.max(bodyNumber(body, 'skip') ?? 0, 0)
    const branch = bodyString(body, 'branch')
    const path = bodyString(body, 'path')
    const author = bodyString(body, 'author')
    const all = bodyString(body, 'all') === 'true'
    const args = [
      'log',
      `--max-count=${String(limit)}`,
      `--skip=${String(skip)}`,
      // 按作者日期倒序，与列表展示的时间列（%aI）同源；用提交日期排序时，
      // rebase 过的提交会在时间列上跳来跳去（19 minutes ago 之后又出现 18 minutes ago）
      '--author-date-order',
      '--date=iso-strict',
      '--abbrev=8',
      '--pretty=format:%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%D%x1f%s%x1e',
    ]

    if (all) args.push('--all')
    else if (branch !== '') args.push(assertRef(branch, 'Branch'))
    // 作者过滤必须下推到 git：列表是分页加载的，只筛已加载的几页会漏掉更早的提交
    if (author !== '') args.push(`--author=^${escapeAuthor(author)} <`)
    if (path !== '') args.push('--', assertRef(path, 'Path'))
    else args.push('--')

    const [result, unpushedResult] = await Promise.all([
      execGit(repo, args, { allowFailure: true, timeoutMs: NETWORK_TIMEOUT }),
      // 未推送提交：本地分支可达、但不被任何远端跟踪分支包含的提交；
      // 取全部分支可让「所有分支」视图下其他本地分支的未推送提交也统一标色
      execGit(repo, ['rev-list', '--branches', '--not', '--remotes'], { allowFailure: true }),
    ])
    let unpushed: string[] = []

    if (unpushedResult.code === 0) {
      unpushed = unpushedResult.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
    } else if (unpushedResult.stderr.trim() !== '') {
      // 空仓库或读取失败时退化为不标色，但保留原始错误供排查
      console.error('[dsh-ide] 读取未推送提交失败:', unpushedResult.stderr.trim())
    }

    return { commits: parseLog(result.stdout), unpushed }
  },

  /** 单个提交的详情、逐文件统计与包含它的分支。 */
  async commitDetail(repo, body) {
    const hash = assertRef(bodyString(body, 'hash'), 'Commit')
    const meta = await execGit(repo, [
      'show',
      '--no-patch',
      '--date=iso-strict',
      '--abbrev=8',
      '--pretty=format:%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%D%x1f%s',
      hash,
    ])
    const [bodyResult, filesResult, statusesResult, branchesResult, headResult] = await Promise.all([
      execGit(repo, ['show', '--no-patch', '--format=%B', hash], { allowFailure: true }),
      // numstat 只给增删行数，状态要另跑一次 name-status，两者按路径合并
      execGit(repo, ['show', '--numstat', '--format=', hash], { allowFailure: true }),
      execGit(repo, ['show', '--name-status', '--format=', hash], { allowFailure: true }),
      execGit(repo, ['branch', '--all', '--contains', hash, '--format=%(refname:short)'], { allowFailure: true }),
      execGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true }),
    ])
    const current = headResult.code === 0 ? headResult.stdout.trim() : ''
    const branches = parseContainsBranches(branchesResult.stdout)
    // HEAD 是「当前分支」的别名，只在当前分支确实包含该提交时显示
    const named = branches.includes(current) && current !== '' ? ['HEAD', ...branches] : branches

    return {
      commit: { ...parseCommit(meta.stdout.trim()), body: bodyResult.stdout.trim() },
      files: mergeFileStatus(parseNumstat(filesResult.stdout), parseNameStatus(statusesResult.stdout)),
      branches: named,
    }
  },

  /**
   * 批量读取多个提交相对父提交的逐文件统计。
   *
   * Log 页签多选提交时右侧文件树要合并所有选中提交的变更文件；逐个调用
   * commitDetail 还会多算分支包含关系与正文，代价不必要。固定并发执行，
   * 避免 Shift 大范围选择时一次拉起过多 git 进程；超过单次上限直接拒绝，
   * 不返回被截断的文件列表。
   */
  async commitsFiles(repo, body) {
    const raw: unknown = body['hashes']

    // 参数不是字符串数组时拒绝，避免把任意对象拼进命令行
    if (!Array.isArray(raw) || raw.some((value) => typeof value !== 'string')) {
      throw new GitError('GIT_FAILED', 'Commit list is invalid')
    }

    const hashes = [...new Set(raw.map((value) => assertRef(String(value), 'Commit')))]

    // 选中数量超过单次上限时整批拒绝：静默截断会让右侧文件树少文件且无从察觉
    if (hashes.length > MAX_COMMIT_FILES_BATCH) {
      throw new GitError(
        'GIT_FAILED',
        `Too many commits selected: ${String(hashes.length)} (max ${String(MAX_COMMIT_FILES_BATCH)})`,
      )
    }

    /** 各提交的逐文件统计；并行读取后按入参顺序组装，Map 保证结果不串位。 */
    const byHash = new Map<string, FileStat[]>()
    /** 下一个要读取的下标：并发任务共享推进，每个提交只读一次。 */
    let next = 0

    /** 并发任务：不断取下一个提交执行，直到列表耗尽。 */
    const worker = async (): Promise<void> => {
      while (next < hashes.length) {
        const hash = hashes[next] ?? ''
        next += 1

        // 与 commitDetail 同口径：numstat 给增删行数，name-status 给状态字母
        const [filesResult, statusesResult] = await Promise.all([
          execGit(repo, ['show', '--numstat', '--format=', hash], { allowFailure: true }),
          execGit(repo, ['show', '--name-status', '--format=', hash], { allowFailure: true }),
        ])

        byHash.set(hash, mergeFileStatus(parseNumstat(filesResult.stdout), parseNameStatus(statusesResult.stdout)))
      }
    }

    await Promise.all(Array.from({ length: Math.min(COMMIT_FILES_CONCURRENCY, hashes.length) }, () => worker()))

    return { commits: hashes.map((hash) => ({ hash, files: byHash.get(hash) ?? [] })) }
  },

  /**
   * 单个提交相对父提交的变更文件。
   *
   * 推送窗点中某个提交时用它换右侧文件树。不能用 `git show` 直接取：合并提交默认
   * 不输出差异，而推送区间里恰恰常见合并提交。改为与第一个父提交比较，合并提交也
   * 能列出它带进来的全部文件；根提交没有父提交，退回 `show` 把整棵树列成新增。
   */
  async commitFiles(repo, body) {
    const hash = assertRef(bodyString(body, 'hash'), 'Commit')
    const diff = await execGit(repo, ['diff', '--name-status', `${hash}^`, hash], { allowFailure: true })

    if (diff.code === 0) return { files: parseNameStatus(diff.stdout) }

    const root = await execGit(repo, ['show', '--name-status', '--format=', hash], { allowFailure: true })

    return { files: parseNameStatus(root.stdout) }
  },

  /**
   * 待推送内容：当前分支、推送目标、未推送提交与待推送文件。
   *
   * 推送目标依次回退：用户在弹窗里选定的远端 → 已跟踪上游 → 远端同名分支 → 远端
   * 还没有该分支。最后一种是首次推送，此时以整个分支历史为区间——否则界面上明明是
   * 第一次推送，却会因为「没有可比对的基准」显示成没有任何待推送内容。
   */
  async pushPreview(repo, body) {
    const [branchResult, upstreamResult, remoteListResult] = await Promise.all([
      execGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true }),
      execGit(repo, ['rev-parse', '--abbrev-ref', '@{u}'], { allowFailure: true }),
      execGit(repo, ['remote'], { allowFailure: true }),
    ])
    const branch = branchResult.code === 0 ? branchResult.stdout.trim() : ''
    const upstream = upstreamResult.code === 0 ? upstreamResult.stdout.trim() : ''
    const remotes = remoteListResult.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
    const preferred = bodyString(body, 'remote')

    if (branch === '') {
      return {
        branch,
        upstream,
        remote: '',
        target: '',
        isNewBranch: false,
        remotes,
        commits: [],
        files: [],
      }
    }

    // 选定的远端必须真实存在，否则回落到跟踪上游推导出的目标
    const target = await resolvePushTarget(
      repo,
      branch,
      upstream,
      remotes,
      remotes.includes(preferred) ? preferred : '',
    )
    const [logResult, filesResult] = await Promise.all([
      execGit(
        repo,
        [
          'log',
          target.exists ? `${target.ref}..HEAD` : 'HEAD',
          // 领先上游几千个提交时，一次拉全量会把解析与 JSON 序列化成本放大到秒级
          '--max-count=200',
          '--author-date-order',
          '--date=iso-strict',
          '--abbrev=8',
          '--pretty=format:%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%D%x1f%s%x1e',
        ],
        { allowFailure: true },
      ),
      target.exists
        ? execGit(repo, ['diff', '--name-status', target.ref, 'HEAD'], { allowFailure: true })
        // 首次推送没有基准，直接列 HEAD 树，避免依赖特定哈希算法生成的空树对象
        : execGit(repo, ['ls-tree', '-r', '--name-only', 'HEAD'], { allowFailure: true }),
    ])

    return {
      branch,
      upstream,
      remote: target.remote,
      target: target.branch,
      isNewBranch: !target.exists,
      remotes,
      commits: parseLog(logResult.stdout),
      files: target.exists ? parseNameStatus(filesResult.stdout) : parseTreePaths(filesResult.stdout),
    }
  },

  /** 本地分支、远程分支与标签。 */
  async branches(repo) {
    const [local, remote, tags, head] = await Promise.all([
      execGit(repo, [
        'for-each-ref',
        '--format=%(refname:short)%1f%(HEAD)%1f%(upstream:short)%1f%(upstream:track,nobracket)%1f%(objectname:short=8)%1f%(subject)',
        'refs/heads',
      ]),
      execGit(repo, [
        'for-each-ref',
        '--format=%(refname:short)%1f%(objectname:short=8)%1f%(subject)',
        'refs/remotes',
      ]),
      execGit(repo, ['for-each-ref', '--format=%(refname:short)%1f%(objectname:short=8)%1f%(subject)', 'refs/tags']),
      execGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true }),
    ])

    return {
      head: head.code === 0 ? head.stdout.trim() : '',
      local: parseLocalBranches(local.stdout),
      remote: parseRefList(remote.stdout, true),
      tags: parseRefList(tags.stdout),
    }
  },

  /**
   * 已配置的远端与地址。
   *
   * Remotes 页签据此渲染列表；远端改名或改地址后重读即可，不需要再跑一次
   * `git remote -v`。读取失败按空列表返回——没配远端是正常状态，不该弹错误。
   */
  async remotes(repo) {
    const result = await execGit(repo, ['remote', '-v'], { allowFailure: true })

    return { remotes: result.code === 0 ? parseRemotes(result.stdout) : [] }
  },

  /**
   * 仓库全部提交的作者，按提交数从多到少排列。
   *
   * User 过滤菜单的候选来源：提交列表是分页加载的，只从已加载的提交里取作者会
   * 漏掉近期没提交的人，搜不到就得一直往下滚动。
   */
  async authors(repo) {
    // 必须与 readLog 取同一个字段（%an）：shortlog 会套用仓库的 .mailmap 把作者
    // 改写成规范名，名字一旦和提交里的原始作者名不同，按它过滤会一条都匹配不上。
    // 限制扫描的提交数：全历史在十万级提交的仓库会触发 16 MB / 30 s 上限，
    // 届时 User 过滤直接失效。两万条足够覆盖活跃作者，超限只影响极早期的一次性作者
    const result = await execGit(repo, ['log', '--all', '--format=%an', '--max-count=20000'], {
      allowFailure: true,
    })

    if (result.code !== 0) return { authors: [] }

    const seen = new Set<string>()
    const authors: string[] = []
    for (const line of result.stdout.split('\n')) {
      const name = line.trim()

      // 保持首次出现的顺序：git log 从新到旧，先出现的作者就是最近提交过的
      if (name === '' || seen.has(name)) continue

      seen.add(name)
      authors.push(name)
    }

    return { authors }
  },

  /** 当前仓库的提交身份；User 过滤菜单的固定 me 项用它。 */
  async user(repo) {
    const result = await execGit(repo, ['config', 'user.name'], { allowFailure: true })

    // 未配置 user.name 不算故障：菜单里的 me 项会置灰
    return { name: result.code === 0 ? result.stdout.trim() : '' }
  },

  /** 搁置列表；没有搁置时返回空数组。 */
  async stashes(repo) {
    const result = await execGit(
      repo,
      ['stash', 'list', '--format=%gd%1f%gs%1f%cr%1f%H'],
      // 没有 stash 或不是仓库都不是故障，交给调用方按空列表处理
      { allowFailure: true },
    )

    return { stashes: parseStashes(result.stdout) }
  },
}

/** 推送目标：远端名、远端分支名与用来取提交区间的引用。 */
interface PushTarget {
  /** 远端名，如 origin。 */
  remote: string
  /** 该远端上的分支名，如 main。 */
  branch: string
  /** 远端跟踪引用；远端还没有该分支时为空串。 */
  ref: string
  /** 远端是否已存在该分支。 */
  exists: boolean
}

/**
 * 判断一个引用是否指向真实提交。
 * @param repo 仓库根
 * @param ref 完整引用名
 * @returns 存在为 true
 */
async function refExists(repo: string, ref: string): Promise<boolean> {
  const result = await execGit(repo, ['rev-parse', '--verify', '--quiet', ref], { allowFailure: true })

  return result.code === 0
}

/**
 * 推导当前分支的推送目标。
 *
 * 用户在弹窗里选定了远端时以它为准；否则用已跟踪上游；没有上游时按
 * branch.<name>.remote / branch.<name>.merge 推出「首次推送将要创建的远端分支」，
 * 两者都没配置就落到第一个远端（通常是 origin）+ 当前分支名。
 * 推导只用于展示与取区间，不写入任何配置。
 * @param repo 仓库根
 * @param branch 当前分支
 * @param upstream 已跟踪上游的短名；没有时为空串
 * @param remotes 已配置的远端名
 * @param preferred 用户在弹窗里选定的远端；未选定时为空串
 * @returns 推送目标
 */
async function resolvePushTarget(
  repo: string,
  branch: string,
  upstream: string,
  remotes: string[],
  preferred: string,
): Promise<PushTarget> {
  const slash = upstream.indexOf('/')
  const [remoteResult, mergeResult] = await Promise.all([
    execGit(repo, ['config', '--get', `branch.${branch}.remote`], { allowFailure: true }),
    execGit(repo, ['config', '--get', `branch.${branch}.merge`], { allowFailure: true }),
  ])
  const configuredRemote = remoteResult.code === 0 ? remoteResult.stdout.trim() : ''
  const configuredMerge = mergeResult.code === 0 ? mergeResult.stdout.trim() : ''
  /** 目标分支名：上游短名 → branch.<name>.merge 的分支名 → 当前分支名。 */
  const name = slash > 0
    ? upstream.slice(slash + 1)
    : configuredMerge.startsWith('refs/heads/')
      ? configuredMerge.slice('refs/heads/'.length)
      : branch

  // 选定了别的远端：同一个分支名推送到该远端，区间改用它自己的远程跟踪引用
  if (preferred !== '') {
    const ref = `refs/remotes/${preferred}/${name}`

    return { remote: preferred, branch: name, ref, exists: await refExists(repo, ref) }
  }

  // 短名带 `/` 才是远程分支；跟踪本地分支时没有对应的远端可指
  if (slash > 0) {
    return {
      remote: upstream.slice(0, slash),
      branch: name,
      ref: `refs/remotes/${upstream}`,
      exists: true,
    }
  }

  // `.` 表示跟踪本地分支，不能当成远端名
  const remote = configuredRemote !== '' && configuredRemote !== '.' ? configuredRemote : (remotes[0] ?? 'origin')
  const ref = `refs/remotes/${remote}/${name}`

  return { remote, branch: name, ref, exists: await refExists(repo, ref) }
}

/**
 * 把 `git ls-tree --name-only` 的逐行路径转成待推送文件。
 *
 * 首次推送没有可比对的基准，这些文件相对远端而言全是新增。
 * @param text 命令输出
 * @returns 文件与状态
 */
function parseTreePaths(text: string): { path: string; status: string }[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((path) => ({ path, status: 'A' }))
}

/**
 * 解析 `git ls-files -u -z` 的输出。
 *
 * 每条记录形如 `<mode> <object> <stage>\t<path>`：stage 1 是基线、2 是我方、
 * 3 是对方。只关心哪些 stage 存在，用来判断两侧是「修改」还是「新增」。
 * @param text 标准输出
 * @returns 路径 → 存在的索引 stage 集合
 */
function parseConflictStages(text: string): Map<string, Set<string>> {
  const stages = new Map<string, Set<string>>()

  for (const record of text.split('\0')) {
    if (record === '') continue

    const tab = record.indexOf('\t')
    if (tab < 0) continue

    const stage = record.slice(0, tab).split(' ')[2]
    if (stage === undefined) continue

    const path = record.slice(tab + 1)
    const existing = stages.get(path) ?? new Set<string>()

    existing.add(stage)
    stages.set(path, existing)
  }

  return stages
}

/**
 * 判断冲突一侧在索引里的状态。
 * @param present 该路径存在的 stage 集合；undefined 表示索引里已经没有未合并条目
 * @param stage 2 表示我方，3 表示对方
 * @returns 新增、修改或删除
 */
function conflictSideStatus(present: Set<string> | undefined, stage: '2' | '3'): string {
  if (present === undefined || !present.has(stage)) return 'deleted'

  // 基线不存在说明这一侧整份都是新增（add/add 冲突两侧都算 Added）
  return present.has('1') ? 'modified' : 'added'
}

/**
 * 读取索引区某个 stage 的文件文本。
 * @param repo 仓库根
 * @param stage 索引 stage：1 基线、2 我方、3 对方
 * @param path 相对路径
 * @returns 文本；该 stage 不存在时为空串
 */
async function readStageText(repo: string, stage: string, path: string): Promise<string> {
  const result = await execGit(repo, ['show', `:${stage}:${path}`], { allowFailure: true })

  return result.code === 0 ? result.stdout : ''
}

/**
 * 转义作者名里的正则元字符。
 *
 * `git log --author` 按正则匹配作者行，而作者名里可能出现括号、方括号等字符，
 * 不转义会让整条命令直接报正则错误。
 * @param name 作者名
 * @returns 可直接拼进 `--author` 的正则片段
 */
function escapeAuthor(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
