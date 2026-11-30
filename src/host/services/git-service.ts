/**
 * 宿主侧 Git 能力底座。
 *
 * Git 一律以 `spawn('git', argv)` 执行，不经过 shell：文件名里的空格、引号与中文
 * 都不会被二次解释，参数注入从根上被排除。
 *
 * 写操作按仓库串行排队。同一个仓库里并发执行 merge / rebase / commit 会互相破坏
 * 索引，排队是正确性要求，不是性能优化。
 */
import { spawn } from 'node:child_process'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

/** 单次调用的输出上限；`log -p` 之类在巨型仓库里可以是几百 MB。 */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

/** stderr 上限：进度与错误提示不需要这么大的空间，超出的部分直接丢弃。 */
const MAX_STDERR_BYTES = 4 * 1024 * 1024

/** 本地操作超时。 */
const DEFAULT_TIMEOUT_MS = 30_000

/** 网络操作（fetch / pull / push）超时。 */
const NETWORK_TIMEOUT_MS = 180_000

/**
 * 各仓库当前可取消命令的终止句柄。
 *
 * 同一仓库的网络写是串行的，因此每个仓库只留最后一个句柄即可：新命令覆盖旧值，
 * 命令结束后清掉；取消请求据此终止正在跑的 git 进程。数量以仓库数为上限，不随
 * 命令次数增长。
 */
const cancelHandles = new Map<string, () => void>()

/** Git 调用的稳定错误码；展示文案由客户端按语言包翻译。 */
export type GitErrorCode =
  | 'GIT_NOT_INSTALLED'
  | 'GIT_FAILED'
  | 'GIT_TIMEOUT'
  | 'GIT_OUTPUT_TOO_LARGE'
  | 'GIT_PATH_OUTSIDE_REPOSITORY'
  | 'GIT_CANCELLED'

/** Git 执行失败，携带可诊断的原始输出。 */
export class GitError extends Error {
  /**
   * 实际执行的命令行；控制台据此在失败时也回显真实命令。
   * 参数校验阶段就被拒绝的调用还没有命令行，此时为空。
   */
  command?: string

  /**
   * @param code 稳定错误码
   * @param message 诊断信息
   * @param stderr Git 的原始错误输出
   */
  constructor(
    readonly code: GitErrorCode,
    message: string,
    readonly stderr = '',
  ) {
    super(message)
    this.name = 'GitError'
  }
}

/** 一次 Git 调用的结果。 */
export interface GitResult {
  /** 标准输出。 */
  stdout: string
  /** 标准错误；Git 把进度与警告写在 stderr。 */
  stderr: string
  /** 退出码。 */
  code: number
}

/**
 * 写操作队列。
 *
 * 分两条通道：本地写（commit / merge / rebase / stash）与网络写（fetch / pull / push）。
 * 同一个仓库里并发执行本地写会破坏索引，串行是正确性要求；但网络写最长可以跑
 * 180 秒，与本地写共用一条队列时，后台自动 fetch 正在跑，用户点提交就要干等它结束。
 * 网络写自己串行（避免同时抢 fetch 锁）即可，不必饿死用户操作。
 */
type QueueLane = 'local' | 'network'

/** 各仓库的排队尾部：键是「通道 + 规范化仓库根」，值是最后一条命令的完成 Promise。 */
const queues = new Map<string, Promise<unknown>>()

/**
 * 工作目录 → 仓库根的缓存。
 *
 * 每个 Git 请求都会先解析一次仓库根，等于每次都多启动一个 git 进程；
 * 而仓库根在一次工作区生命周期内几乎不变，缓存一小段时间即可省掉这些重复开销。
 */
const repositoryCache = new Map<string, { root: string | undefined; at: number }>()

/** 仓库根缓存的有效期；`git init` 之后要能在一小段时间内被发现。 */
const REPOSITORY_CACHE_TTL_MS = 30_000

/**
 * 「不是仓库」结论的缓存有效期。
 *
 * 比仓库根短得多：用户在终端里 `git init` 或恢复 .git 后，界面要能很快回到
 * 版本控制状态；而负结论原本只是为了省掉每轮一次的 rev-parse，拖太久反而误判。
 */
const NON_REPOSITORY_CACHE_TTL_MS = 5_000

/** 缓存条目上限：会话工作区数量有限，超出时整体清空即可。 */
const MAX_REPOSITORY_CACHE = 64

/**
 * 在指定仓库上串行执行一个任务。
 * @param repo 仓库根
 * @param task 待执行任务
 * @returns 任务结果
 */
export function serialized<T>(repo: string, task: () => Promise<T>, lane: QueueLane = 'local'): Promise<T> {
  // 尾斜杠、`.` 段与大小写不敏感文件系统都可能让同一仓库拿到两个键，
  // 规范化后同一仓库才真的共享一把锁（Git 自己会再解析真实路径）
  const key = `${lane}:${resolve(repo)}`
  const previous = queues.get(key) ?? Promise.resolve()
  const next = previous.then(task, task)

  // 队列只关心「上一件事结束」，成功失败都要继续，因此登记一份吞掉错误的副本
  const settled = next.catch(() => undefined)

  queues.set(key, settled)

  void settled.then(() => {
    // 队尾仍是自己时说明后面没有新任务，删掉条目避免 Map 随仓库数量无限增长
    if (queues.get(key) === settled) queues.delete(key)
  })

  return next
}

/**
 * 以 `argv` 数组执行一条 Git 命令。
 * @param repo 工作目录
 * @param args 参数数组，不含 `git`
 * @param options 超时与是否允许非零退出码
 * @returns 输出、退出码与原始参数
 */
export function execGit(
  repo: string,
  args: string[],
  options: { timeoutMs?: number; allowFailure?: boolean; cancelable?: boolean } = {},
): Promise<GitResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  // core.quotepath 默认 true，git 会把非 ASCII 路径整段加双引号并转成八进制字节
  // （中文 `全局提示词.md` 变成 `"\345\205\250\345\261\200..."`），提交详情、
  // 推送预览的文件树拿到这种路径既无法打开也拼不出目录层级。统一在入口关掉，
  // 所有读路径的命令都直接输出 UTF-8 原文
  const argv = ['-c', 'core.quotepath=false', ...args]

  // 失败时把真实命令行带回客户端，控制台才能在命令未跑通时也回显具体参数
  const fail = (code: GitErrorCode, message: string, stderr = ''): GitError => {
    const error = new GitError(code, message, stderr)
    error.command = displayCommand(argv)

    return error
  }

  return new Promise<GitResult>((resolvePromise, reject) => {
    let child: ReturnType<typeof spawn>

    try {
      // GIT_OPTIONAL_LOCKS=0 避免只读命令去抢索引锁，与 IDE 并行打开时更安全；
      // 独立进程组让超时能连同 fetch 起的 ssh / remote helper 一起终止
      child = spawn('git', argv, {
        cwd: repo,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
        detached: process.platform !== 'win32',
      })
    } catch (error) { // git 不存在时 spawn 直接抛错
      reject(fail('GIT_NOT_INSTALLED', `Unable to start git: ${String(error)}`))

      return
    }

    const out: Buffer[] = []
    const err: Buffer[] = []
    let bytes = 0
    /** stderr 已累积的字节数。 */
    let stderrBytes = 0
    let settled = false

    /**
     * 终止 git 及其派生进程。
     *
     * 只杀主进程时，`fetch` 拉起的 ssh / remote helper 会继续存活并占着网络连接与
     * 文件句柄。以独立进程组启动后，对组发信号即可收干净。
     * @param signal 信号
     */
    const killChild = (signal: NodeJS.Signals): void => {
      if (process.platform !== 'win32' && child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal)

          return
        } catch (error) { // 进程组已消失属正常收尾，退回单进程信号
          console.error('[dsh-ide] 终止 git 进程组失败，改为终止主进程:', error)
        }
      }

      try {
        child.kill(signal)
      } catch (error) {
        console.error('[dsh-ide] 终止 git 进程失败:', error)
      }
    }

    /** 是否由用户取消：close 时据此返回「已取消」而不是一条看不出原因的失败。 */
    let cancelled = false

    // 可取消命令（网络操作与检出）登记终止句柄，状态栏的取消按钮据此终止进程。
    // 只保留本仓库最新的一个句柄：同一仓库的写命令按仓库串行，不存在同时两个
    const cancelHandle = (): void => {
      cancelled = true
      killChild('SIGTERM')
    }

    if (options.cancelable === true) cancelHandles.set(repo, cancelHandle)

    const timer = setTimeout(() => {
      if (settled) return

      settled = true
      clearTimeout(timer)
      killChild('SIGKILL')
      reject(fail('GIT_TIMEOUT', `git ${argv.join(' ')} timed out`))
    }, timeoutMs)

    // 长间隔定时器不应单独把进程钉在事件循环里
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength

      if (bytes > MAX_OUTPUT_BYTES) {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          killChild('SIGKILL')
          reject(fail('GIT_OUTPUT_TOO_LARGE', 'git output exceeded the size limit'))
        }

        return
      }

      out.push(chunk)
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      // stderr 也要收口：fetch/pull 的进度与错误会持续写入，没有上限时一次失败
      // 就能在内存里堆出几百 MB，close 时再拼接一次会把主线程拖住
      if (stderrBytes >= MAX_STDERR_BYTES) return

      stderrBytes += chunk.byteLength
      err.push(chunk)
    })

    // 流上的 'error'（管道破裂、EIO）没有监听器时会被 EventEmitter 直接抛出，
    // 升级成宿主进程的未捕获异常。这里统一收敛成一次 Git 失败
    const failStream = (error: Error): void => {
      if (settled) return

      settled = true
      clearTimeout(timer)
      killChild('SIGKILL')
      reject(fail('GIT_FAILED', `git output stream failed: ${String(error)}`))
    }

    child.stdout?.on('error', failStream)
    child.stderr?.on('error', failStream)

    child.on('error', (error) => {
      if (settled) return

      settled = true
      clearTimeout(timer)
      reject(fail('GIT_NOT_INSTALLED', `git failed to start: ${String(error)}`))
    })

    child.on('close', (code) => {
      if (settled) return

      settled = true
      clearTimeout(timer)

      // 句柄仍指向自己时才清：期间可能已开始下一条命令并覆盖了登记
      if (cancelHandles.get(repo) === cancelHandle) cancelHandles.delete(repo)

      const stdout = Buffer.concat(out).toString('utf8')
      const stderr = Buffer.concat(err).toString('utf8')

      // 用户主动取消：单独的错误码，客户端据此提示「已取消」而不是把 git 的
      // 中断输出当成故障
      if (cancelled) {
        reject(fail('GIT_CANCELLED', 'Operation cancelled'))

        return
      }

      if (code !== 0 && options.allowFailure !== true) {
        reject(fail('GIT_FAILED', stderr.trim() || `git ${argv[0] ?? ''} failed`, stderr))

        return
      }

      resolvePromise({ stdout, stderr, code: code ?? 0 })
    })
  })
}

/**
 * 取消某个仓库正在运行的可取消命令。
 * @param repo 仓库根
 * @returns 是否确实终止了正在运行的任务
 */
export function cancelRepoRun(repo: string): boolean {
  const handle = cancelHandles.get(repo)

  if (handle === undefined) return false

  cancelHandles.delete(repo)
  handle()

  return true
}

/**
 * 把参数数组拼成可展示的命令行。
 *
 * 只用于控制台回显，不参与执行；含空格或特殊字符的参数加双引号，保证复制出来
 * 的文本与真实执行一致。
 * @param argv 参数数组
 * @returns 以 `git` 开头的命令行
 */
export function displayCommand(argv: string[]): string {
  const quoted = argv.map((item) =>
    /^[A-Za-z0-9_./:=@+^~-]+$/.test(item) ? item : `"${item.replace(/"/g, '\\"')}"`,
  )

  return `git ${quoted.join(' ')}`
}

/**
 * 找到工作区所属仓库的根。
 * @param cwd 工作区根
 * @returns 仓库根；不是仓库时返回 undefined
 */
export async function resolveRepository(cwd: string): Promise<string | undefined> {
  const cached = repositoryCache.get(cwd)

  if (cached !== undefined) {
    const ttl = cached.root === undefined ? NON_REPOSITORY_CACHE_TTL_MS : REPOSITORY_CACHE_TTL_MS

    if (Date.now() - cached.at < ttl) return cached.root
  }

  let root: string | undefined

  try {
    const result = await execGit(cwd, ['rev-parse', '--show-toplevel'], { allowFailure: true })

    root = result.code === 0 ? result.stdout.trim() : undefined
  } catch (error) { // git 缺失时按「不是仓库」处理，由调用方统一提示
    console.error('[dsh-ide] Failed to resolve repository:', cwd, error)
  }

  // 连「不是仓库」的结论一起缓存：否则非仓库工作区每次请求都白跑一个 rev-parse
  if (repositoryCache.size >= MAX_REPOSITORY_CACHE) repositoryCache.clear()

  repositoryCache.set(cwd, { root, at: Date.now() })

  return root
}

/**
 * 丢掉某个工作目录的仓库根缓存。
 *
 * 工作区里的 .git 会在插件之外被删除或重建（终端里 `rm -rf .git`、`git init`），
 * 缓存不能等 TTL 到期才更新，否则在这段时间里界面会继续把它当成仓库。
 * @param cwd 工作区根
 */
export function forgetRepository(cwd: string): void {
  repositoryCache.delete(cwd)
}

/**
 * 新仓库初始化时写入的 .gitignore 内容。
 *
 * 面向通用工作区：系统文件、IDE 目录、日志与主流语言的构建产物都在里面，
 * 避免刚初始化就被 node_modules、target、__pycache__ 之类灌满变更列表。
 */
const DEFAULT_GITIGNORE = `# macOS
.DS_Store

# Windows
Thumbs.db

# IDE
.idea/
.vscode/
*.iml

# 日志
*.log

# Node
node_modules/
dist/
build/

# Python
__pycache__/
*.py[cod]
.venv/
venv/

# Java / Kotlin / Rust 构建输出
target/
*.class

# 环境变量
.env
.env.local
`

/**
 * 在刚初始化的仓库里补一份 .gitignore。
 *
 * 只在文件不存在时创建：已有 .gitignore 的项目一律不动，避免覆盖用户自己的规则。
 * 写入失败只记日志，不让「创建忽略文件」失败否定仓库本身已经初始化成功。
 * @param dir 工作区根
 * @returns 是否新建了 .gitignore
 */
async function writeDefaultGitignore(dir: string): Promise<boolean> {
  const target = resolve(dir, '.gitignore')

  try {
    // wx 保证「只在不存在时创建」，并发或已有文件都不会被覆盖
    await writeFile(target, DEFAULT_GITIGNORE, { encoding: 'utf8', flag: 'wx' })

    return true
  } catch (error) { // EEXIST 属正常情况（项目自带 .gitignore），其余错误要留痕
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      console.error('[dsh-ide] Failed to create default .gitignore:', target, error)
    }

    return false
  }
}

/**
 * 把工作目录初始化为 Git 仓库。
 *
 * 这是唯一不需要「已经是仓库」的 Git 操作，因此不经过 resolveRepository，
 * 直接以工作区根为 cwd 执行 `git init`；成功后必须丢掉该目录的仓库根缓存，
 * 否则缓存期内仍会被判成「不是仓库」，用户刚初始化完却看不到任何变化。
 * 仓库建好后顺带补一份默认 .gitignore（已有则不动）。
 * @param dir 工作区根
 * @returns 真实命令行与输出，以及是否新建了 .gitignore
 */
export async function initRepository(
  dir: string,
): Promise<{ command: string; stdout: string; stderr: string; ignoredCreated: boolean }> {
  const result = await execGit(dir, ['init'])

  repositoryCache.delete(dir)

  const ignoredCreated = await writeDefaultGitignore(dir)

  return {
    command: displayCommand(['init']),
    stdout: result.stdout,
    stderr: result.stderr,
    ignoredCreated,
  }
}

/**
 * 校验一个 ref 或路径参数。
 *
 * argv 数组已杜绝命令注入，但 `--upload-pack=...` 这类以连字符开头的值仍会被 git
 * 当成选项解释，因此一律拒绝。
 * @param value 用户传入的 ref 或路径
 * @param label 字段名，用于错误提示
 * @returns 原值
 */
export function assertRef(value: string, label: string): string {
  if (value === '' || value.startsWith('-') || /[\0\n\r]/.test(value)) {
    throw new GitError('GIT_FAILED', `${label} is not a valid value`)
  }

  return value
}

/**
 * 把仓库内相对路径解析成绝对路径，并校验没有越出仓库。
 * @param repo 仓库根
 * @param relative 相对路径
 * @returns 绝对路径
 */
export function resolveInside(repo: string, relative: string): string {
  const target = resolve(repo, assertRef(relative, 'Path'))

  if (target !== repo && !target.startsWith(repo + sep)) {
    throw new GitError('GIT_PATH_OUTSIDE_REPOSITORY', 'Path is outside the repository')
  }

  return target
}

/**
 * 读取工作区文件文本。
 *
 * 只读小文件：超过上限的文本交给差异视图展示「过大」，避免宿主被一个 500MB 的
 * 日志文件拖住。
 * @param repo 仓库根
 * @param relative 相对路径
 * @param maxBytes 可读取上限
 * @returns 文本与字节数；文件不存在时文本为空串
 */
export async function readWorktreeText(
  repo: string,
  relative: string,
  maxBytes: number,
): Promise<{ text: string; bytes: number }> {
  const target = resolveInside(repo, relative)

  try {
    const info = await stat(target)

    // 目录不是可比较的文件内容，交给上层按空文件处理
    if (!info.isFile()) return { text: '', bytes: 0 }
    if (info.size > maxBytes) return { text: '', bytes: info.size }

    const buffer = await readFile(target)

    return { text: buffer.toString('utf8'), bytes: buffer.byteLength }
  } catch (error) { // 文件被删除是差异的常见一侧，不当作故障
    const code = (error as NodeJS.ErrnoException).code

    if (code !== 'ENOENT') console.error('[dsh-ide] Failed to read worktree file:', target, error)

    return { text: '', bytes: 0 }
  }
}

/**
 * 原子写入工作区文件。
 *
 * 冲突解决方案要按「临时文件 + rename」落盘：直接覆盖时若进程中途退出，工作区
 * 会留下半份内容，而冲突解决阶段最不能出现的就是「既不是我的版本也不是远端的版本」。
 * @param repo 仓库根
 * @param relative 相对路径
 * @param text 新内容
 */
export async function writeWorktreeText(repo: string, relative: string, text: string): Promise<void> {
  const target = resolveInside(repo, relative)
  const temporary = `${target}.dsh-ide-${String(process.pid)}.tmp`

  try {
    await writeFile(temporary, text, 'utf8')
    await rename(temporary, target)
  } catch (error) {
    // 失败时临时文件可能已经落盘，清掉避免在工作区里留下无主文件
    await rm(temporary, { force: true }).catch((cleanupError: unknown) => {
      console.error('[dsh-ide] Failed to remove temporary conflict file:', temporary, cleanupError)
    })
    console.error('[dsh-ide] Failed to write merge result:', target, error)

    throw new GitError('GIT_FAILED', `Unable to write ${relative}: ${String(error)}`)
  }
}

/**
 * 读取某个 ref 下的文件文本。
 * @param repo 仓库根
 * @param ref 提交或引用；空串表示索引区
 * @param relative 相对路径
 * @returns 文本；该 ref 下没有此文件时为空串
 */
export async function readBlobText(repo: string, ref: string, relative: string): Promise<string> {
  const object = ref === '' ? `:${assertRef(relative, 'Path')}` : `${assertRef(ref, 'Ref')}:${assertRef(relative, 'Path')}`
  const result = await execGit(repo, ['show', object], { allowFailure: true })

  return result.code === 0 ? result.stdout : ''
}

/**
 * 判断某个 ref 下是否存在该路径。
 *
 * 差异视图据此区分「新增文件」与「已有文件」：新增文件在该 ref 里没有旧版本，
 * 右侧要取工作区内容，而不是索引区里可能还是空 blob 的那份。
 * @param repo 仓库根
 * @param ref 提交或引用
 * @param relative 相对路径
 * @returns 是否存在
 */
export async function blobExists(repo: string, ref: string, relative: string): Promise<boolean> {
  const object = `${assertRef(ref, 'Ref')}:${assertRef(relative, 'Path')}`
  const result = await execGit(repo, ['cat-file', '-e', object], { allowFailure: true })

  return result.code === 0
}

/** 网络操作使用的超时，供写方法显式传入。 */
export const NETWORK_TIMEOUT = NETWORK_TIMEOUT_MS
