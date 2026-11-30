/**
 * 工作台服务总线。
 *
 * feature 之间不互相 import，共享状态一律经过这里：工作台外壳在挂载时创建一份，
 * 通过 props 交给每个 feature 视图。总线只持有「状态 + 订阅」，不做任何渲染，
 * 因此它可以在不依赖 React 的情况下被单测或脚本调用。
 */
import { apiGet, apiPost } from '../../common/api'
import type { DialogFrameStore } from '../../common/dialog-size'
import { notifyGitActivity } from '../../common/git-activity'
import { safeSetItem } from '../../common/storage-maintenance'
import { mentionFileInComposer, mentionRangeInComposer as mentionFileRangeInComposer } from './composer-mention'
import type { ComposerMentionResult } from './composer-mention'
import type {
  DiffSource,
  GitBranchInfo,
  GitPanelSelection,
  IdeContextMenuRequest,
  IdeFocusArea,
  IdeServices,
  IdeSettingsView,
  IdeToast,
  ToastKind,
  TreeSelection,
} from './contract'

/** 右下角提示的停留时长：与 IDEA 的通知气球一致，3 秒后自动消失。 */
const TOAST_DURATION_MS = 3000

/**
 * Git 状态刷新的合并窗口。
 *
 * 自动保存、树刷新、Git 操作可能在同一小段时间里连续触发；一次 `git status` 在大仓库上
 * 要几十到几百毫秒，拉完后还会扇出到多个订阅者各自再发请求，必须合并。
 */
const GIT_STATUS_DEBOUNCE_MS = 250

/** 设置写入的合并窗口：连点设置页、拖弹窗尺寸都会连续触发，合并后只发一次。 */
const SETTINGS_SAVE_DEBOUNCE_MS = 150

/** 默认设置；宿主设置接口返回前先用它渲染。 */
export const DEFAULT_SETTINGS: IdeSettingsView = {
  fontSize: 12,
  lineHeight: 1.2,
  tabSize: 2,
  autoSave: true,
  autoSaveDelayMs: 500,
  autoFetchSeconds: 60,
  searchExclude: '',
  terminalShell: '',
  theme: 'system',
  updateProjectMode: 'merge',
  updateProjectSkipDialog: false,
  dialogSizes: {},
}

/**
 * 配色缓存键。
 *
 * 设置存在宿主侧，只能异步读；工作台挂载的第一帧拿不到真实值，若用户设置的是
 * 强制深色而宿主是浅色，首帧会按「跟随宿主」渲染成浅色（白输入框、浅灰选中块），
 * 随后设置返回才切深色，肉眼就是一下白闪。把上次的配色同步缓存在本地，首帧
 * 直接按它渲染即可消除这帧闪光。
 */
const THEME_CACHE_KEY = 'dsh-ide.theme.v1'

/**
 * 读取上次缓存的配色。
 *
 * 聊天页的分支浮层也要按 IDE 配色渲染，但它同样只能异步拿到设置，因此复用这份
 * 本地缓存作为首帧取值，避免深色偏好下先闪一下浅色浮层。
 * @returns 缓存的主题；没有缓存、存储不可用或内容非法时返回 undefined
 */
export function readCachedTheme(): IdeSettingsView['theme'] | undefined {
  try {
    const raw = window.localStorage.getItem(THEME_CACHE_KEY)

    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw

    return undefined
  } catch (error) { // 隐私模式下读不到缓存只影响首帧观感，继续用默认值
    console.error('[dsh-ide] 读取配色缓存失败:', error)

    return undefined
  }
}

/**
 * 把最新配色写入缓存，供下次打开工作台的首帧使用。
 * @param theme 最新配色
 */
function writeCachedTheme(theme: IdeSettingsView['theme']): void {
  safeSetItem(THEME_CACHE_KEY, theme)
}

/** 简单的订阅集合。 */
class Listeners<T extends unknown[]> {
  private readonly set = new Set<(...args: T) => void>()

  /**
   * 注册监听。
   * @param listener 回调
   * @returns 取消订阅函数
   */
  add(listener: (...args: T) => void): () => void {
    this.set.add(listener)

    return () => {
      this.set.delete(listener)
    }
  }

  /**
   * 通知全部监听；单个监听抛错不影响其它监听。
   * @param args 转发给监听者的参数
   */
  emit(...args: T): void {
    for (const listener of this.set) {
      try {
        listener(...args)
      } catch (error) { // 一个订阅者出错不应打断其余订阅者
        console.error('[dsh-ide] 服务总线监听器抛错:', error)
      }
    }
  }
}

/** 运行配置的跨组件意图：编辑某条，或新建一条。 */
export type RunConfigIntent = { kind: 'edit'; id: string } | { kind: 'create' }

/** 工作台服务实现。 */
export class WorkbenchServices implements IdeServices {
  private rootValue = ''
  private readonly rootListeners = new Listeners<[]>()

  private activeFileValue: string | null = null
  private readonly activeFileListeners = new Listeners<[]>()
  /** 项目树选中项；由项目树写入，工具栏等外壳部件据此判断能否对选中项执行操作。 */
  private selectionValue: TreeSelection | null = null
  private readonly selectionListeners = new Listeners<[]>()

  /** 最后获得焦点的区域；由外壳统一写入，顶部工具栏据此决定 Show Diff 的对象。 */
  private focusAreaValue: IdeFocusArea | null = null
  private readonly focusAreaListeners = new Listeners<[]>()

  /** Git 面板选中的变更文件；由 Git 面板写入，顶部 Show Diff 据此定位对象。 */
  private gitPanelSelectionValue: GitPanelSelection | null = null
  private readonly gitPanelSelectionListeners = new Listeners<[]>()

  private readonly revealLineListeners = new Listeners<[string, number]>()
  /**
   * 尚未被编辑器消费的跳转意图。
   *
   * 首次打开文件时 `openTab` 只是 setState，编辑器还没挂载；紧接着同步 emit 的
   * 跳转请求会因为没有订阅者而丢失（从搜索/项目树跳到未打开文件的行 100% 复现）。
   * 这里留一份待消费的意图，编辑器内核就绪后自己取走。
   */
  private pendingRevealValue: { path: string; line: number; at: number } | null = null
  private readonly invalidateListeners = new Listeners<[string | undefined]>()

  private toastList: IdeToast[] = []
  private toastSequence = 0
  private readonly toastListeners = new Listeners<[]>()

  private settingsValue: IdeSettingsView = {
    ...DEFAULT_SETTINGS,
    theme: readCachedTheme() ?? DEFAULT_SETTINGS.theme,
  }
  private readonly settingsListeners = new Listeners<[]>()

  /** Git 状态刷新的合并定时器；null 表示没有待执行的刷新。 */
  private gitStatusTimer: number | null = null

  /** 设置写入的合并定时器。 */
  private settingsSaveTimer: number | null = null
  /** 设置 POST 是否在飞行中；在途时新改动只记 pending，回来后再发一次。 */
  private settingsSaveInFlight = false
  /** 在途期间是否又有新改动。 */
  private settingsSavePending = false
  /**
   * 用户是否已经本地改过设置。
   *
   * 首帧的异步 GET 可能晚于用户第一次操作返回；此时用它挡住「旧值覆盖刚改的值」。
   */
  private settingsTouched = false
  /** 是否已卸载；卸载后不再向 React 订阅者广播或弹提示。 */
  private disposed = false
  /** 尚未到时的提示定时器；卸载时统一清理，避免继续保活本实例。 */
  private readonly toastTimers = new Set<number>()
  /** Git 状态在途时是否又有新的刷新请求：回来后再补一次。 */
  private gitStatusPending = false

  /** 弹窗几何信息存取：与其它设置同一份文档，按弹窗标识各存一份尺寸与位置。 */
  readonly dialogSizes: DialogFrameStore = {
    read: () => this.settingsValue.dialogSizes,
    save: (key, frame) => {
      this.updateSettings({ dialogSizes: { ...this.settingsValue.dialogSizes, [key]: frame } })
    },
  }

  /** 待处理的运行配置意图；顶部下拉点「编辑」「新增」时写入，运行面板消费后清空。 */
  private runConfigIntentValue: RunConfigIntent | null = null
  private readonly runConfigIntentListeners = new Listeners<[]>()

  /** 待处理的开终端意图：终端面板挂载或已挂载时取走并执行。 */
  private terminalAtValue: string | null = null
  private readonly terminalAtListeners = new Listeners<[string]>()

  /** 待处理的文件历史意图：顶部 Show History 写入，Git 面板消费后清空。 */
  private fileHistoryValue: string | null = null
  private readonly fileHistoryListeners = new Listeners<[string]>()

  /** 待处理的「Git 面板切到 Local Changes」意图：状态栏 Changes 写入，Git 面板消费后清空。 */
  private gitLocalChangesPending = false
  private readonly gitLocalChangesListeners = new Listeners<[]>()
  /** Git 面板当前是否停在 Local Changes 页签：状态栏据此区分「再点收起」与「切回变更列表」。 */
  private gitLocalTabActiveValue = false

  private gitStatusValue: ReadonlyMap<string, string> = new Map()
  /**
   * 当前分支与它相对上游的偏离数量。
   *
   * 与 `gitStatusValue` 出自同一次 `git status`，随同一个订阅一起广播：分支名与
   * 同步箭头是两份视图，但只有一个事实来源，避免各显示方各自跑 git 得出不同结论。
   */
  private gitBranchInfoValue: GitBranchInfo = { branch: '', ahead: 0, behind: 0, pendingCommit: false }
  /** 被忽略路径集合；null 表示这次会话还没读到过，项目树据此避免先铺满再收起。 */
  private gitIgnoredValue: ReadonlySet<string> | null = null
  /**
   * 当前工作区是否为 Git 仓库。
   *
   * 初值与换工作区时都保持「是」：真正结论要等宿主回话，期间先显示入口，避免
   * 每次切换工作区都闪一下图标；非仓库结论回来后随状态一起广播。
   */
  private gitRepositoryValue = true
  private readonly gitStatusListeners = new Listeners<[]>()

  /** 当前打开的右键菜单；全插件同一时间只显示一个。 */
  private contextMenuValue: IdeContextMenuRequest | null = null
  private readonly contextMenuListeners = new Listeners<[]>()

  /** 外部注入的动作：打开文件、差异、页面。由外壳接线，避免总线直接依赖 React 状态。 */
  readonly actions: {
    openFile(path: string): void
    openDiff(source: DiffSource): void
    openPage(kind: 'settings'): void
    openConflict(path: string): void
    openMerge(path: string): void
    revealLine(path: string, line: number): void
    openBottomPanel(id: string): void
    closeBottomPanel(): void
    openToolWindow(id: string): void
    /** 当前对话的会话 id：@到对话 的插入目标，随承载面与对话切换变化。 */
    conversationSessionId(): string
  }

  /** 进行中的 Git 状态请求，用于避免并发重复拉取。 */
  private gitStatusInFlight = false

  /**
   * @param platform 宿主提供的平台能力
   */
  constructor(
    platform: {
      openFile(path: string): void
      openDiff(source: DiffSource): void
      openPage(kind: 'settings'): void
      openConflict(path: string): void
      openMerge(path: string): void
      revealLine(path: string, line: number): void
      openBottomPanel(id: string): void
      closeBottomPanel(): void
      openToolWindow(id: string): void
      /** 当前对话的会话 id：@到对话 的插入目标，随承载面与对话切换变化。 */
      conversationSessionId(): string
    },
  ) {
    this.actions = platform
  }

  get root(): string {
    return this.rootValue
  }

  /**
   * 设置当前会话的工作区根；变化时通知订阅者。
   * @param root 绝对路径
   */
  setRoot(root: string): void {
    if (this.rootValue === root) return

    this.rootValue = root
    // 换了工作区，旧的忽略集合对新仓库不成立，回到「未读到」等下一次拉取
    this.gitIgnoredValue = null
    // 旧仓库的状态字母与分支结论对新仓库毫无意义，先清空再等新结论，避免短时显示上一个仓库的 M/A
    this.gitStatusValue = new Map()
    this.gitBranchInfoValue = { branch: '', ahead: 0, behind: 0, pendingCommit: false }
    this.gitRepositoryValue = true
    this.rootListeners.emit()
    this.gitStatusListeners.emit()
    // 会话换了项目，Git 状态必须重新取
    this.refreshGitStatus()
  }

  subscribeRoot(listener: () => void): () => void {
    return this.rootListeners.add(listener)
  }

  openFile(path: string): void {
    this.actions.openFile(path)
  }

  openDiff(source: DiffSource): void {
    this.actions.openDiff(source)
  }

  openPage(kind: 'settings'): void {
    this.actions.openPage(kind)
  }

  openConflict(path: string): void {
    this.actions.openConflict(path)
  }

  openMerge(path: string): void {
    this.actions.openMerge(path)
  }

  activeFile(): string | null {
    return this.activeFileValue
  }

  /**
   * 更新活动文件；变化时通知订阅者。
   * @param path 相对路径；null 表示编辑器区没有文件标签
   */
  setActiveFile(path: string | null): void {
    if (this.activeFileValue === path) return

    this.activeFileValue = path
    this.activeFileListeners.emit()
  }

  subscribeActiveFile(listener: () => void): () => void {
    return this.activeFileListeners.add(listener)
  }

  selection(): TreeSelection | null {
    return this.selectionValue
  }

  /**
   * 更新项目树选中项；变化时通知订阅者。
   * @param selection 选中项；null 表示清空
   */
  setSelection(selection: TreeSelection | null): void {
    // 路径与类型都没变时不广播，避免工具栏跟着无意义的重复选中重渲染
    if (this.selectionValue !== null && selection !== null) {
      if (this.selectionValue.path === selection.path && this.selectionValue.directory === selection.directory) return
    } else if (this.selectionValue === null && selection === null) {
      return
    }

    this.selectionValue = selection
    this.selectionListeners.emit()
  }

  subscribeSelection(listener: () => void): () => void {
    return this.selectionListeners.add(listener)
  }

  focusArea(): IdeFocusArea | null {
    return this.focusAreaValue
  }

  /**
   * 更新焦点区域；变化时通知订阅者。
   * @param area 新区域
   */
  setFocusArea(area: IdeFocusArea): void {
    if (this.focusAreaValue === area) return

    this.focusAreaValue = area
    this.focusAreaListeners.emit()
  }

  subscribeFocusArea(listener: () => void): () => void {
    return this.focusAreaListeners.add(listener)
  }

  gitPanelSelection(): GitPanelSelection | null {
    return this.gitPanelSelectionValue
  }

  /**
   * 更新 Git 面板选中项；变化时通知订阅者。
   * @param selection 选中项；null 表示面板里没有选中文件
   */
  setGitPanelSelection(selection: GitPanelSelection | null): void {
    // 同一项的路径与暂存归属都没变时不广播，避免工具栏跟着无意义的重复选中重渲染
    if (this.gitPanelSelectionValue !== null && selection !== null) {
      if (
        this.gitPanelSelectionValue.path === selection.path &&
        this.gitPanelSelectionValue.staged === selection.staged
      ) {
        return
      }
    } else if (this.gitPanelSelectionValue === null && selection === null) {
      return
    }

    this.gitPanelSelectionValue = selection
    this.gitPanelSelectionListeners.emit()
  }

  subscribeGitPanelSelection(listener: () => void): () => void {
    return this.gitPanelSelectionListeners.add(listener)
  }

  revealLine(path: string, line: number): void {
    // 先记意图再打开：编辑器可能在 openTab 之后才挂载
    this.pendingRevealValue = { path, line, at: Date.now() }
    this.actions.revealLine(path, line)
  }

  subscribeRevealLine(listener: (path: string, line: number) => void): () => void {
    return this.revealLineListeners.add(listener)
  }

  /**
   * 发布一次跳转请求；由编辑器区在打开标签后调用。
   * @param path 相对路径
   * @param line 行号（1 起）
   */
  publishRevealLine(path: string, line: number): void {
    this.revealLineListeners.emit(path, line)
  }

  /**
   * 取走某条路径的待跳转行号；只返回一次。
   *
   * 意图超过一分钟视为过期：用户从搜索里跳转后关掉文件、过很久又打开同一文件时，
   * 不应该被自动滚到那一行。
   * @param path 相对工作区根的路径
   * @returns 待跳转行号；没有或已过期时返回 null
   */
  consumePendingReveal(path: string): number | null {
    const pending = this.pendingRevealValue

    if (pending === null || pending.path !== path) return null

    this.pendingRevealValue = null

    return Date.now() - pending.at > 60_000 ? null : pending.line
  }

  /**
   * 弹一条右下角的临时提示（工作台唯一的消息提示通道）。
   *
   * 不打断操作、不需要关闭：到时自动消失，只保留最近几条，连续操作时旧的提示
   * 直接顶掉，避免在角落堆一列。
   * @param kind 类型，决定图标配色
   * @param message 正文
   */
  toast(kind: ToastKind, message: string): void {
    if (this.disposed) return

    this.toastSequence += 1

    const toast: IdeToast = { id: this.toastSequence, kind, message }

    this.toastList = [...this.toastList, toast].slice(-3)
    this.toastListeners.emit()

    // 到时按 id 移除：期间可能又弹了新的提示，不能整列表清空
    const timer = window.setTimeout(() => {
      this.toastTimers.delete(timer)
      this.toastList = this.toastList.filter((item) => item.id !== toast.id)
      this.toastListeners.emit()
    }, TOAST_DURATION_MS)

    this.toastTimers.add(timer)
  }

  subscribeToasts(listener: () => void): () => void {
    return this.toastListeners.add(listener)
  }

  toasts(): IdeToast[] {
    return this.toastList
  }

  dismissToast(id: number): void {
    this.toastList = this.toastList.filter((toast) => toast.id !== id)
    this.toastListeners.emit()
  }

  settings(): IdeSettingsView {
    return this.settingsValue
  }

  /**
   * 从宿主读取设置。
   *
   * 用户在设置返回前已经改过设置时不再应用远端值：首帧 GET 与第一次点击是
   * 两个独立的异步序列，晚到的旧值会把用户刚改的选项覆盖回去。
   */
  async loadSettings(): Promise<void> {
    const result = await apiGet<IdeSettingsView>('/settings')

    if (!result.ok) {
      console.error('[dsh-ide] 读取设置失败:', result.error)

      return
    }

    if (this.settingsTouched || this.disposed) return

    this.settingsValue = { ...DEFAULT_SETTINGS, ...result.value }
    // 校准首帧用的缓存，下次挂载直接按真实配色渲染
    writeCachedTheme(this.settingsValue.theme)
    this.settingsListeners.emit()
  }

  /**
   * 本地更新设置并异步落盘。
   *
   * 写入做 150ms 合并 + 在途合并：设置页连点、弹窗尺寸连续拖拽都只发一次请求；
   * 在途时的新改动记 pending，等当前请求回来再发最新值（last-write-wins），
   * 既不丢改动，也不会让两个请求互相覆盖。
   * @param patch 要修改的字段
   */
  updateSettings(patch: Partial<IdeSettingsView>): void {
    const next = { ...this.settingsValue, ...patch }

    this.settingsValue = next
    this.settingsTouched = true
    writeCachedTheme(next.theme)
    this.settingsListeners.emit()

    if (this.settingsSaveTimer !== null) window.clearTimeout(this.settingsSaveTimer)

    this.settingsSaveTimer = window.setTimeout(() => {
      this.settingsSaveTimer = null
      this.flushSettings()
    }, SETTINGS_SAVE_DEBOUNCE_MS)
  }

  /**
   * 发送一次设置写入；在途时只登记 pending，不并发发请求。
   */
  private flushSettings(): void {
    if (this.disposed) return

    if (this.settingsSaveInFlight) {
      this.settingsSavePending = true

      return
    }

    this.settingsSaveInFlight = true
    this.settingsSavePending = false

    const payload = this.settingsValue

    void apiPost<IdeSettingsView>('/settings', payload as unknown as Record<string, unknown>)
      .then((result) => {
        if (!result.ok) {
          console.error('[dsh-ide] 保存设置失败:', result.error)
          this.toast('error', `Settings were not saved: ${result.error.message}`)
        }
      })
      .finally(() => {
        this.settingsSaveInFlight = false

        // 在途期间又有改动：用当前最新值再发一次，保证最后一次编辑一定落盘
        if (this.settingsSavePending) {
          this.settingsSavePending = false
          this.flushSettings()
        }
      })
  }

  subscribeSettings(listener: () => void): () => void {
    return this.settingsListeners.add(listener)
  }

  gitStatus(): ReadonlyMap<string, string> {
    return this.gitStatusValue
  }

  gitBranchInfo(): GitBranchInfo {
    return this.gitBranchInfoValue
  }

  gitRepository(): boolean {
    return this.gitRepositoryValue
  }

  gitIgnored(): ReadonlySet<string> | null {
    return this.gitIgnoredValue
  }

  subscribeGitStatus(listener: () => void): () => void {
    return this.gitStatusListeners.add(listener)
  }

  /**
   * 从宿主拉取 Git 状态并映射成「相对路径 → 状态字母」。
   *
   * 项目树与状态栏都消费这份映射，所以只在总线里拉一次；并发触发直接合并。
   */
  refreshGitStatus(): void {
    if (this.rootValue === '' || this.disposed) return

    // 广播给拿不到本实例的承载面（聊天页分支按钮），让它们同步重读分支与领先/落后
    notifyGitActivity()

    // 还没读到过忽略集合时立刻请求：项目树要等这份数据才渲染行，
    // 合并窗口的等待在这里只会让面板多空一会儿
    if (this.gitIgnoredValue === null) {
      if (this.gitStatusTimer !== null) {
        window.clearTimeout(this.gitStatusTimer)
        this.gitStatusTimer = null
      }

      this.loadGitStatus()

      return
    }

    // 合并窗口内重复触发只保留一次；真正拉取在 loadGitStatus 里做
    if (this.gitStatusTimer !== null) return

    this.gitStatusTimer = window.setTimeout(() => {
      this.gitStatusTimer = null
      this.loadGitStatus()
    }, GIT_STATUS_DEBOUNCE_MS)
  }

  /**
   * 真正拉取 Git 状态并广播。
   *
   * 并发触发直接合并：前一次还没回来时不再发起第二次请求。
   */
  private loadGitStatus(): void {
    if (this.rootValue === '' || this.disposed) return

    // 在途时记 pending：调用方的意图不能丢，否则提交/切分支后状态最长 15 秒不更新
    if (this.gitStatusInFlight) {
      this.gitStatusPending = true

      return
    }

    this.gitStatusInFlight = true

    void apiPost<{
      branch: string
      upstream?: { upstream: string; ahead: number; behind: number; gone: boolean }
      staged: { path: string; indexStatus: string; worktreeStatus: string }[]
      unstaged: { path: string; indexStatus: string; worktreeStatus: string }[]
      untracked: { path: string; indexStatus: string; worktreeStatus: string }[]
      conflicted: { path: string; indexStatus: string; worktreeStatus: string }[]
      ignored?: string[]
    }>('/git/exec', { method: 'status', cwd: this.rootValue })
      .then((result) => {
        if (result.ok === false) {
          // 不是仓库属于正常状态，不打扰用户；其余错误才提示
          if (result.error.code !== 'GIT_NOT_REPOSITORY') console.error('[dsh-ide] 读取 Git 状态失败:', result.error)
          this.gitStatusValue = new Map()
          this.gitBranchInfoValue = { branch: '', ahead: 0, behind: 0, pendingCommit: false }
          this.gitIgnoredValue = new Set()
          // 只有宿主明确回答「不是仓库」才隐藏 Git 入口；git 未安装之类的故障仍按仓库处理，
          // 否则用户会以为项目没进版本控制而反复找初始化入口
          this.gitRepositoryValue = result.error.code !== 'GIT_NOT_REPOSITORY'
        } else {
          const map = new Map<string, string>()
          const value = result.value

          // 同一个文件可能同时在暂存区与工作区有状态（如已 add 的新增又改了），
          // 此时以索引区状态为准：IDEA 里 `A` + `M` 仍显示为绿色的新增。
          // 先写工作区状态，再让索引区状态与冲突覆盖它。
          for (const item of value.unstaged) map.set(item.path, item.worktreeStatus)
          for (const item of value.staged) map.set(item.path, item.indexStatus)
          for (const item of value.conflicted) map.set(item.path, 'C')
          for (const item of value.untracked) map.set(item.path, '?')

          this.gitStatusValue = map
          /*
           * 分支与箭头和状态映射同源：领先/落后取自 `## branch...upstream [ahead N]`
           * 头行，与文件列表出自同一次 git 调用，两者不会出现半新半旧的组合。
           * 待提交标记直接看映射是否非空，省掉再比一次四组变更的长度。
           */
          this.gitBranchInfoValue = {
            branch: value.branch,
            ahead: value.upstream?.ahead ?? 0,
            behind: value.upstream?.behind ?? 0,
            pendingCommit: map.size > 0,
          }
          this.gitIgnoredValue = new Set(value.ignored ?? [])
          this.gitRepositoryValue = true
        }

        this.gitStatusListeners.emit()
      })
      .finally(() => {
        this.gitStatusInFlight = false

        // 在途期间的刷新请求在这里补发一次；连续多次请求也只补一次
        if (this.gitStatusPending) {
          this.gitStatusPending = false
          this.loadGitStatus()
        }
      })
  }

  invalidate(path?: string): void {
    this.invalidateListeners.emit(path)
  }

  subscribeInvalidate(listener: (path?: string) => void): () => void {
    return this.invalidateListeners.add(listener)
  }

  openBottomPanel(id: string): void {
    this.actions.openBottomPanel(id)
  }

  requestRunConfigEdit(id: string): void {
    this.runConfigIntentValue = { kind: 'edit', id }
    this.runConfigIntentListeners.emit()
    this.actions.openBottomPanel('run')
  }

  requestRunConfigCreate(): void {
    this.runConfigIntentValue = { kind: 'create' }
    this.runConfigIntentListeners.emit()
    this.actions.openBottomPanel('run')
  }

  consumeRunConfigIntent(): RunConfigIntent | null {
    const intent = this.runConfigIntentValue
    this.runConfigIntentValue = null

    return intent
  }

  subscribeRunConfigIntent(listener: () => void): () => void {
    return this.runConfigIntentListeners.add(listener)
  }

  requestTerminalAt(path: string): void {
    this.terminalAtValue = path
    this.terminalAtListeners.emit(path)
    this.actions.openBottomPanel('terminal')
  }

  consumeTerminalAt(): string | null {
    const path = this.terminalAtValue
    this.terminalAtValue = null

    return path
  }

  subscribeTerminalAt(listener: (path: string) => void): () => void {
    return this.terminalAtListeners.add(listener)
  }

  requestFileHistory(path: string): void {
    this.fileHistoryValue = path
    this.fileHistoryListeners.emit(path)
    this.actions.openBottomPanel('git')
  }

  consumeFileHistory(): string | null {
    const path = this.fileHistoryValue
    this.fileHistoryValue = null

    return path
  }

  subscribeFileHistory(listener: (path: string) => void): () => void {
    return this.fileHistoryListeners.add(listener)
  }

  /**
   * 打开 Git 面板并停在 Local Changes 页签。
   *
   * 面板默认回到上次激活的页签（可能是 Log、Console），只调 openBottomPanel 会让
   * 状态栏的变更数量看起来「点了没反应」，因此额外送一个切页签意图。
   */
  requestGitLocalChanges(): void {
    this.gitLocalChangesPending = true
    this.gitLocalChangesListeners.emit()
    this.actions.openBottomPanel('git')
  }

  /**
   * 取走待处理的 Local Changes 意图。
   * @returns 有待办时返回 true，取走后清空
   */
  consumeGitLocalChanges(): boolean {
    const pending = this.gitLocalChangesPending
    this.gitLocalChangesPending = false

    return pending
  }

  /**
   * 订阅 Local Changes 意图。
   * @param listener 接收方
   * @returns 取消订阅
   */
  subscribeGitLocalChanges(listener: () => void): () => void {
    return this.gitLocalChangesListeners.add(listener)
  }

  /**
   * 上报 Git 面板当前是否停在 Local Changes 页签。
   *
   * 页签是 git feature 的内部状态，外壳不认识；但它决定状态栏的变更数量点第二次
   * 是收起还是切页签，所以由面板挂载期间主动同步一份只读结论给总线。
   * @param active 是否停在变更列表
   */
  setGitLocalTabActive(active: boolean): void {
    this.gitLocalTabActiveValue = active
  }

  /**
   * Git 面板当前是否停在 Local Changes 页签。
   * @returns 停在变更列表时返回 true；面板未挂载时是 false
   */
  gitLocalTabActive(): boolean {
    return this.gitLocalTabActiveValue
  }

  /**
   * 把文件 @ 到当前对话输入框。
   *
   * 插入动作在宿主 composer 里完成，总线只转发并回传结果；成功/失败文案由调用方
   * 按自己的命名空间给出。目标会话取自平台注入的 `conversationSessionId`，而不是
   * feature 手里的 sessionId：对话页弹窗固定在打开时的会话上渲染，用户切换对话后
   * 两者并不相同。
   */
  mentionInComposer(path: string, directory: boolean): ComposerMentionResult {
    return mentionFileInComposer(this.actions.conversationSessionId(), path, directory)
  }

  /**
   * 把文件的一段行范围 @ 到当前对话输入框。
   *
   * 目标会话的取法与 `mentionInComposer` 一致；行号是否被宿主解析不在总线关心范围，
   * 这里只负责把引用送进当前的输入模型。
   * @param path 相对工作区根的路径
   * @param startLine 起始行（1 起）
   * @param endLine 结束行（1 起，含）
   */
  mentionRangeInComposer(path: string, startLine: number, endLine: number): ComposerMentionResult {
    return mentionFileRangeInComposer(this.actions.conversationSessionId(), path, startLine, endLine)
  }

  closeBottomPanel(): void {
    this.actions.closeBottomPanel()
  }

  openToolWindow(id: string): void {
    this.actions.openToolWindow(id)
  }

  openContextMenu(request: IdeContextMenuRequest): void {
    this.contextMenuValue = request
    this.contextMenuListeners.emit()
  }

  closeContextMenu(): void {
    if (this.contextMenuValue === null) return

    this.contextMenuValue = null
    this.contextMenuListeners.emit()
  }

  contextMenu(): IdeContextMenuRequest | null {
    return this.contextMenuValue
  }

  subscribeContextMenu(listener: () => void): () => void {
    return this.contextMenuListeners.add(listener)
  }

  /**
   * 释放本实例持有的定时器。
   *
   * 工作台卸载后服务实例不再被引用，但挂着未清理的 toast / Git 刷新 / 设置写入
   * 定时器会继续保活它，并在无人订阅时反复广播。所有定时器必须在卸载时撤销。
   */
  dispose(): void {
    this.disposed = true

    if (this.gitStatusTimer !== null) {
      window.clearTimeout(this.gitStatusTimer)
      this.gitStatusTimer = null
    }

    if (this.settingsSaveTimer !== null) {
      window.clearTimeout(this.settingsSaveTimer)
      this.settingsSaveTimer = null
    }

    for (const timer of this.toastTimers) window.clearTimeout(timer)

    this.toastTimers.clear()
    this.toastList = []
    this.gitStatusPending = false
  }
}
