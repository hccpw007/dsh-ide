/**
 * 宿主侧运行配置进程服务。
 *
 * 用户在表单里写的是「一条完整命令」，例如 `pnpm dev` 或 `A=1 pnpm build && pnpm start`。
 * 这类写法必须交给 shell 解释，否则 `&&`、变量赋值、管道全部失效。因此固定用
 * `[shell, '-lc', command]`：命令串始终是数组里的**一个元素**，不经过任何字符串拼接，
 * 既支持用户日常写法，又不引入注入面（设计 11.1）。
 *
 * 输出进环形缓冲：进程可能连续打印几百 MB，客户端只增量拉取，宿主只保留最近一段。
 */
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'

import type { RunConfig } from './settings-service'

/** 每个进程保留的输出字节上限。 */
const MAX_BUFFER_BYTES = 512 * 1024

/** 停止进程的宽限期，超时后升级为 SIGKILL。 */
const KILL_GRACE_MS = 3000

/** PTY 的默认列数：够放下长命令行，避免进度条被折成多行。 */
const DEFAULT_PTY_COLS = 200

/** PTY 的默认行数。 */
const DEFAULT_PTY_ROWS = 50

/** PTY 列数下限：再窄的终端连一行命令都放不下。 */
const MIN_PTY_COLS = 20

/** PTY 列数上限：防止客户端传来异常值把 PTY 撑爆。 */
const MAX_PTY_COLS = 500

/** PTY 行数下限：低于这个值，命令的表格与进度条会错乱。 */
const MIN_PTY_ROWS = 8

/** PTY 行数上限：同理，避免异常值。 */
const MAX_PTY_ROWS = 200

/** PTY 行列数。 */
export interface PtySize {
  /** 列数。 */
  cols: number
  /** 行数。 */
  rows: number
}

/**
 * 已结束实例的保留上限。
 *
 * 每个实例最多保留 512KB 输出，而实例只有显式「移除」才会释放；不自动回收时
 * 长会话里反复运行会把内存单调推高。
 */
const MAX_FINISHED_INSTANCES = 20

/** 单个运行实例。 */
export interface RunProcess {
  /** 实例 id：同一配置可以并行多个实例，因此不能只按配置 id 区分。 */
  id: string
  /** 配置 id。 */
  configId: string
  /** 配置名称。 */
  name: string
  /** 完整命令串。 */
  command: string
  /** 工作目录。 */
  cwd: string
  /**
   * 发起运行的工作区根路径。
   *
   * 进程表在宿主侧是全局的（关掉工作台也不停进程），面板据此只展示当前项目的实例；
   * 不拿 cwd 判断：配置的 cwd 允许填子目录，和项目根不是一回事。
   */
  root: string
  /** 进程状态。 */
  state: 'running' | 'exited' | 'failed'
  /** 退出码；运行中为 null。 */
  exitCode: number | null
  /** 启动时间（毫秒）。 */
  startedAt: number
  /** 结束时间（毫秒）；运行中为 null。 */
  endedAt: number | null
  /** 启动失败的原因。 */
  error?: string
  /** 已输出的字节总数，客户端据此做增量拉取。 */
  bytes: number
}

/** 进程表：键是实例 id。 */
const processes = new Map<string, RunProcess>()

/** 一个实例的输出缓冲。 */
interface OutputBuffer {
  /** 保留的输出分块，按时间顺序；追加只 push，不做整段拼接。 */
  chunks: string[]
  /** 当前仍保留的分块字节数，用于裁剪时只做减法。 */
  retainedBytes: number
  /**
   * 累计写出的**字符**总数（含已丢弃的部分）。
   *
   * 计数必须与返回文本的 `slice` 单位一致：旧实现按字节记数、按字符切片，
   * 中文输出下偏移量会比实际字符数大三倍，每次轮询都重发整段，表现为重复内容。
   */
  chars: number
  /** 分块合并后的文本缓存；undefined 表示需要重建。 */
  text: string | undefined
}

/** 运行缓冲：键是实例 id。 */
const buffers = new Map<string, OutputBuffer>()

/** 子进程句柄：键是实例 id。 */
const children = new Map<string, ReturnType<typeof spawn>>()

/** 实例 id 的自增序号。 */
let sequence = 0

/**
 * 选择执行命令的 shell。
 *
 * 优先用户设置，其次是环境变量 `SHELL`，最后 `/bin/sh`；与设计 11.1 的顺序一致。
 * @param configured 用户设置的 shell 路径
 * @returns shell 可执行文件路径
 */
function shellPath(configured: string): string {
  if (configured !== '') return configured

  const fromEnv = process.env.SHELL
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv

  return process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
}

/**
 * PTY 模式下给子进程 stdin 用的额外文件描述符。
 *
 * 见 `ptyWrapper` 里的 ` <&3`：父进程一直持有这个管道的写端，子进程读 stdin
 * 就只会阻塞而不会读到 EOF。
 */
const PTY_STDIN_FD = 3

/**
 * 生成 PTY 包装脚本。
 *
 * `$0` 是登录 shell、`$1` 是用户命令串：两者都由 argv 传入，因此这里不需要把命令
 * 拼进脚本文本，注入面与直接 `spawn(shell, ['-lc', command])` 完全相同。
 * `stty` 先设好行列，否则 PTY 默认 0×0，进度条会挤成一行。
 *
 * 行列必须跟随运行面板的实际尺寸：`vite` 这类工具清屏时按 `stdout.rows` 输出等量
 * 换行把旧内容顶出屏幕，PTY 行数与面板行数不一致时旧内容只会被推开一段距离，
 * 面板中央就会留下一大块空白。
 *
 * 最后的 ` <&3` 把子进程的 stdin 接到父进程持有的管道上，不能用 PTY 自己的 stdin：
 * macOS 的 `script` 只接受 `/dev/null` 作 stdin（其它类型会报 tcgetattr 失败），而它
 * 从 `/dev/null` 读到 EOF 后会把 `^D` 写进 PTY，子进程的 stdin 随即 EOF——`vite`、
 * `npm run` 这类工具检测到终端关闭就直接正常退出（exit 0），表现成「刚启动就结束」。
 * @param size 终端行列
 * @returns 包装脚本
 */
function ptyWrapper(size: PtySize): string {
  return `stty cols ${String(size.cols)} rows ${String(size.rows)} 2>/dev/null; exec "$0" -lc "$1" <&${String(PTY_STDIN_FD)}`
}

/**
 * 把客户端传来的行列钳制到安全范围。
 *
 * 缺项与非有限值一律退回默认尺寸：PTY 尺寸只影响换行与进度条宽度，不值得为一次
 * 异常参数让启动失败。
 * @param input 客户端给出的尺寸，可能缺项
 * @returns 可用的尺寸
 */
function normalizePtySize(input: { cols?: number; rows?: number }): PtySize {
  /** 缺失或非数字时使用默认值，其余夹到上下限之间。 */
  const clamp = (value: number | undefined, min: number, max: number, fallback: number): number => {
    if (value === undefined || !Number.isFinite(value)) return fallback

    return Math.min(max, Math.max(min, Math.round(value)))
  }

  return {
    cols: clamp(input.cols, MIN_PTY_COLS, MAX_PTY_COLS, DEFAULT_PTY_COLS),
    rows: clamp(input.rows, MIN_PTY_ROWS, MAX_PTY_ROWS, DEFAULT_PTY_ROWS),
  }
}

/** 一次子进程启动的可执行文件与参数。 */
interface LaunchSpec {
  /** 可执行文件。 */
  file: string
  /** argv。 */
  args: string[]
  /** 是否通过 PTY 启动：决定 stdio 布局与伪影清洗。 */
  pty: boolean
}

/**
 * 构造子进程启动参数。
 *
 * 关键差异在「子进程能不能看到终端」：`dotnet build`、`npm`、`vite` 这类工具只有在
 * stdout 是 TTY 时才输出颜色与进度条，走管道会退化成纯文本——这正是运行面板与
 * 终端面板显示不一致的原因。macOS 用系统自带的 `script` 分配一个 PTY，语义与
 * 终端面板一致；其它平台保持原来的管道执行。
 * @param shell 登录 shell 路径
 * @param command 用户命令串
 * @param size PTY 行列
 * @returns 启动参数
 */
function launchSpec(shell: string, command: string, size: PtySize): LaunchSpec {
  // 只有 macOS 的 script 支持「把后续参数透传给 -c」，可在不拼接字符串的前提下
  // 分配 PTY；其它平台退回管道执行，避免为了 PTY 拼接用户命令
  if (process.platform === 'darwin') {
    return {
      file: '/usr/bin/script',
      args: ['-q', '/dev/null', '/bin/sh', '-c', ptyWrapper(size), shell, command],
      pty: true,
    }
  }

  return { file: shell, args: ['-lc', command], pty: false }
}

/**
 * 构造子进程环境变量。
 *
 * PTY 下必须让工具自己判断终端能力：`FORCE_COLOR` 与 `NO_COLOR` 都会覆盖它们的
 * 探测结果——前者强制上色、后者强制去色，两种都会让输出偏离真实终端。
 *
 * TERM 要连 `dumb` 一起覆盖：宿主进程常常跑在没有终端的环境里（`TERM=dumb`），
 * 继承下去会让 dotnet、npm 这些工具认定「终端不支持颜色」而输出纯文本。
 * @returns 环境变量
 */
function launchEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }

  delete env.FORCE_COLOR
  // 宿主从终端里启动时可能带着 NO_COLOR：它会让命令在 PTY 里也输出纯文本，
  // 与终端面板同一命令的样子不一致
  delete env.NO_COLOR

  // dumb / 空串都表示「无终端能力」，与真实终端面板的环境不符
  if (env.TERM === undefined || env.TERM === '' || env.TERM === 'dumb') env.TERM = 'xterm-256color'
  if (env.COLORTERM === undefined || env.COLORTERM === '') env.COLORTERM = 'truecolor'

  return env
}

/**
 * macOS `script` 启动时回显的伪影，不是命令输出。
 *
 * 内容是字面的 `^D` 加两次退格（`5e 44 08 08`），不是 0x04 控制字符——
 * 按控制字符写正则永远匹配不上，伪影会原样留在输出开头。
 */
const PTY_PREAMBLE = /^\^D\x08\x08/

/**
 * 剥掉 PTY 启动伪影。
 * @param chunk 首个输出分块
 * @returns 去掉伪影的分块
 */
function stripPtyPreamble(chunk: string): string {
  return chunk.replace(PTY_PREAMBLE, '')
}

/**
 * 终止一个实例的整棵进程树。
 *
 * 用户命令交给 shell 后往往还会 fork 出真正的服务进程（`pnpm dev` → node → vite），
 * 只对 shell 发信号会留下继续占用端口与 CPU 的孙进程。因此进程以独立进程组启动，
 * 终止时对整个组发信号；组已不存在（进程已退出）时退回单进程信号。
 * @param id 实例 id
 * @param signal 信号
 */
function killTree(id: string, signal: NodeJS.Signals): void {
  const child = children.get(id)
  if (child === undefined) return

  if (process.platform !== 'win32' && child.pid !== undefined) {
    try {
      // 负 pid 表示「整个进程组」，detached 启动的 shell 是组长
      process.kill(-child.pid, signal)

      return
    } catch (error) { // 进程或进程组已消失属正常收尾，退回单进程信号即可
      console.error('[dsh-ide] 终止进程组失败，改为终止 shell:', id, error)
    }
  }

  child.kill(signal)
}

/**
 * 回收最旧的已结束实例。
 *
 * 只回收已结束的：运行中的实例是用户正在用的东西，不能悄悄杀掉。
 */
function pruneFinished(): void {
  const finished = [...processes.values()]
    .filter((record) => record.state !== 'running')
    .sort((left, right) => left.startedAt - right.startedAt)
  const surplus = finished.length - MAX_FINISHED_INSTANCES

  for (const record of surplus > 0 ? finished.slice(0, surplus) : []) {
    processes.delete(record.id)
    buffers.delete(record.id)
  }
}

/**
 * 向环形缓冲追加输出。
 *
 * 高频输出的进程每秒可能来上千块，因此这里只做 push 与计数：超限时从头整块丢弃，
 * 代价与丢弃的块数成正比。若每块都拼接并切片 512KB，光内存拷贝就能吃满一个核。
 * @param id 实例 id
 * @param chunk 新输出
 */
function appendOutput(id: string, chunk: string): void {
  // 实例已被移除（dispose 之后管道里残留的收尾输出）时不再重建缓冲：
  // 否则会留下一条没有任何入口能删除的条目，凭空占 512KB
  if (!processes.has(id)) return

  const current = buffers.get(id) ?? { chunks: [], retainedBytes: 0, chars: 0, text: '' }
  const chunkBytes = Buffer.byteLength(chunk)

  current.chunks.push(chunk)
  current.retainedBytes += chunkBytes
  current.chars += chunk.length
  current.text = undefined

  // 至少保留最新一块：单个 chunk 本身超上限时不丢它，否则客户端永远拿不到内容
  let dropped = 0
  let droppedBytes = 0

  while (current.retainedBytes - droppedBytes > MAX_BUFFER_BYTES && dropped < current.chunks.length - 1) {
    droppedBytes += Buffer.byteLength(current.chunks[dropped] ?? '')
    dropped += 1
  }

  // 一次性 splice 掉整段：高频输出时逐块 shift 每次都搬一次剩余元素，总成本滚成平方级
  if (dropped > 0) {
    current.chunks.splice(0, dropped)
    current.retainedBytes -= droppedBytes
  }

  buffers.set(id, current)

  const record = processes.get(id)
  if (record !== undefined) record.bytes += chunk.length
}

/**
 * 取缓冲的合并文本；分块变化后只重建一次，后续轮询直接复用。
 * @param buffer 输出缓冲
 * @returns 当前保留的全部文本
 */
function bufferTextOf(buffer: OutputBuffer): string {
  if (buffer.text === undefined) buffer.text = buffer.chunks.join('')

  return buffer.text
}

/**
 * 读取某个实例从指定字节位置开始的输出。
 *
 * 客户端保存「已消费字节数」，宿主按缓冲区现状回给增量；缓冲被裁剪时返回整段，
 * 由客户端按自身长度判断是否重绘。
 * @param id 实例 id
 * @param offset 客户端已消费的字节数
 * @returns 增量文本与最新字节数
 */
export function readOutput(id: string, offset: number): { text: string; bytes: number; overflowed: boolean } {
  const buffer = buffers.get(id)

  if (buffer === undefined) return { text: '', bytes: 0, overflowed: false }

  // 没有新输出是轮询的常态，此时不需要合并分块，直接空返回
  if (offset >= buffer.chars) return { text: '', bytes: buffer.chars, overflowed: false }

  const text = bufferTextOf(buffer)
  // 客户端要求的字符数超过仍保留的文本量，说明中间那段已被环形缓冲裁掉
  const pending = buffer.chars - Math.max(0, offset)
  const overflowed = pending > text.length
  const available = overflowed ? text.length : pending

  return { text: text.slice(text.length - available), bytes: buffer.chars, overflowed }
}

/**
 * 列出运行实例。
 * @param root 工作区根路径；传入时只返回该项目启动的实例，省略则返回全部
 * @returns 实例元信息（不含输出），按启动时间倒序
 */
export function listProcesses(root?: string): RunProcess[] {
  const all = [...processes.values()]

  // 面板只展示当前项目的实例；不传 root 时保持全局视图，留给宿主自身排查
  const scoped = root === undefined ? all : all.filter((record) => record.root === root)

  return scoped.sort((left, right) => right.startedAt - left.startedAt)
}

/**
 * 启动一个运行配置。
 * @param config 配置
 * @param settingsShell 用户设置的 shell 路径
 * @param root 发起运行的工作区根路径，写入实例以便按项目过滤
 * @param size 运行面板终端的行列；缺省时用固定的默认值
 * @returns 新建的实例
 */
export function startRun(
  config: RunConfig,
  settingsShell: string,
  root: string,
  size?: { cols?: number; rows?: number },
): RunProcess {
  pruneFinished()

  sequence += 1

  const id = `run-${Date.now()}-${sequence}`
  const record: RunProcess = {
    id,
    configId: config.id,
    name: config.name,
    command: config.command,
    cwd: config.cwd === '' ? homedir() : config.cwd,
    root,
    state: 'running',
    exitCode: null,
    startedAt: Date.now(),
    endedAt: null,
    bytes: 0,
  }

  processes.set(id, record)
  buffers.set(id, { chunks: [], retainedBytes: 0, chars: 0, text: '' })

  const shell = shellPath(settingsShell)
  const spec = launchSpec(shell, config.command, normalizePtySize(size ?? {}))

  let child: ReturnType<typeof spawn>

  try {
    child = spawn(spec.file, spec.args, {
      cwd: record.cwd,
      env: launchEnv(),
      // script 自己的 stdin 必须是 ignore：它只接受 /dev/null，换成管道或 FIFO 会因
      // tcgetattr 不受支持而直接退出。PTY 模式下再多给一个管道给子进程当 stdin（见 ptyWrapper）
      stdio: spec.pty ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      // 独立进程组：停止时才能连同 shell fork 出的服务进程一起终止
      detached: process.platform !== 'win32',
    })
  } catch (error) { // spawn 同步抛错时要回滚已登记的记录，否则留下永久「运行中」的幽灵实例
    console.error('[dsh-ide] 启动运行实例失败:', id, error)
    processes.delete(id)
    buffers.delete(id)

    throw error
  }

  children.set(id, child)

  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')

  /**
   * 子进程 stdin 的保持端。
   *
   * 这里一直不写、也不关闭：一旦关闭，命令的 stdin 立刻 EOF，`vite`、`npm run`
   * 这类工具会当成终端已断开而正常退出。实例结束时销毁它，让还可能活着的子进程
   * 读到 EOF 自行收尾，不留孤儿。
   */
  const stdinKeepAlive = spec.pty ? (child.stdio[PTY_STDIN_FD] ?? null) : null

  /** 释放 stdin 保持端；重复调用无副作用。 */
  const releaseStdin = (): void => {
    if (stdinKeepAlive !== null && typeof stdinKeepAlive.destroy === 'function') stdinKeepAlive.destroy()
  }

  // PTY 会把 stdout 与 stderr 合并到同一路，另一个管道只会收到伪影，这里不用处理
  /** 首个分块要剥掉 script 的启动伪影，否则输出开头会多出控制字符。 */
  let firstChunk = true

  /** 把一块输出写进缓冲，剥掉首个分块里的 PTY 伪影。 */
  const write = (chunk: string): void => {
    const text = firstChunk ? stripPtyPreamble(chunk) : chunk

    firstChunk = false

    if (text !== '') appendOutput(id, text)
  }

  child.stdout?.on('data', write)
  child.stderr?.on('data', write)

  // 流上的 'error'（管道破裂、EIO）没有监听器会被 EventEmitter 直接抛出，
  // 长跑 dev server 在终端会话销毁时可能触发，后果是宿主进程整体退出
  const failStream = (error: Error): void => {
    console.error('[dsh-ide] 运行实例输出流异常:', id, error)
    appendOutput(id, `\n[dsh-ide] Output stream failed: ${error.message}\n`)
    record.state = 'failed'
    record.error = error.message
    record.endedAt = Date.now()
    children.delete(id)
    releaseStdin()
  }

  child.stdout?.on('error', failStream)
  child.stderr?.on('error', failStream)

  child.on('error', (error) => {
    // 启动失败（命令不存在、无权限）要落到可读文案，而不是让界面一直转圈
    appendOutput(id, `\n[dsh-ide] Failed to start: ${error.message}\n`)
    record.state = 'failed'
    record.error = error.message
    record.endedAt = Date.now()
    children.delete(id)
    releaseStdin()
  })

  // 用 exit 而不是 close 收敛状态：close 要等所有管道持有者退出才触发，
  // 命令 fork 出的服务进程常驻时它永远不来，实例会一直显示「运行中」且无法停止
  child.on('exit', (code, signal) => {
    const suffix = signal === null ? `exit code ${String(code)}` : `terminated by signal ${signal}`

    appendOutput(id, `\n[dsh-ide] Process exited (${suffix})\n`)

    record.state = record.state === 'failed' ? 'failed' : 'exited'
    record.exitCode = code
    record.endedAt = Date.now()
    children.delete(id)
    releaseStdin()
  })

  return record
}

/**
 * 停止一个实例：先 SIGTERM，宽限期后 SIGKILL。
 * @param id 实例 id
 * @returns 是否找到并终止了该实例
 */
export function stopRun(id: string): boolean {
  if (!children.has(id)) return false

  killTree(id, 'SIGTERM')

  const timer = setTimeout(() => {
    if (children.has(id)) killTree(id, 'SIGKILL')
  }, KILL_GRACE_MS)

  timer.unref?.()

  return true
}

/**
 * 移除一个已结束的实例与其缓冲。
 * @param id 实例 id
 * @returns 是否移除
 */
export function disposeRun(id: string): boolean {
  killTree(id, 'SIGKILL')

  children.delete(id)
  buffers.delete(id)

  return processes.delete(id)
}

/**
 * 结束全部实例；插件卸载时调用，避免留下孤儿进程。
 */
export function stopAllRuns(): void {
  for (const id of children.keys()) {
    killTree(id, 'SIGKILL')
    console.log('[dsh-ide] 插件卸载，已终止运行实例:', id)
  }

  // 进程表与输出缓冲一并释放：只清 children 会让插件重载后残留「运行中」的幽灵实例
  children.clear()
  processes.clear()
  buffers.clear()
}
