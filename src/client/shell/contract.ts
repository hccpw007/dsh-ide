/**
 * IDE feature 契约。
 *
 * 与 all-in-one 的差异：那边的 feature 只有「设置页卡片」一种形态（entry/page 或 switch），
 * 这里的功能是**常驻槽位**，因此按「渲染到哪里」分类，而不是按「有没有独立页面」分类。
 * 五类槽位互斥，各自只要求一个必需字段，具体校验见 registry.ts。
 *
 * 服务接口也定义在这里：feature 只能依赖契约，不能反向 import 外壳实现，
 * 否则「功能自包含、壳子零功能」的边界会在第一次需要共享状态时被打破。
 */
import type { ComponentType, ReactNode } from 'react'

import type { IdeContextMenuRequest } from '../../common/context-menu'
import type { DiffSource } from '../../common/diff-source'
import type { DialogFrame, DialogFrameStore } from '../../common/dialog-size'
import type { LocaleDictionaries } from '../../common/locale'
import type { FeatureHostExtension } from '../../types/host'
import type { Translate } from '../../types/plugin'

import type { ComposerMentionResult } from './composer-mention'

// 右键菜单的请求类型与差异来源都定义在公共层：Git 面板与差异标签两个 feature 共用同一套取数
export type { IdeContextMenuRequest } from '../../common/context-menu'
export type { DiffSource } from '../../common/diff-source'

/** 编辑器标签页的身份，决定持久化与去重键。 */
export interface EditorTabKey {
  /** 标签类型：文件、差异、冲突或内置页面。 */
  kind: 'file' | 'diff' | 'settings' | 'conflict'
  /** 同类型内的唯一标识（路径、差异源序列化串等）。 */
  id: string
}

/** 一个打开的编辑器标签页。 */
export interface EditorTab {
  /** 标签身份。 */
  key: EditorTabKey
  /** 标签标题。 */
  title: string
  /** 差异来源；仅 diff 标签有值。 */
  source?: DiffSource
  /** 文件相对工作区根的路径；仅 file 标签有值。 */
  path?: string
}

/** 信息提示的种类。 */
export type ToastKind = 'info' | 'error' | 'success'

/** 一条临时提示；几秒后自动消失，工作台里所有消息提示都用它承载。 */
export interface IdeToast {
  /** 自增 id。 */
  id: number
  /** 类型，决定图标与配色。 */
  kind: ToastKind
  /** 正文。 */
  message: string
}

/** 当前分支与它相对上游的偏离数量；所有分支名显示方共用这一份结论。 */
export interface GitBranchInfo {
  /** 当前分支名；游离 HEAD 时为 `HEAD`，还没读到或不是仓库时为空串。 */
  branch: string
  /** 领先上游的提交数；0 表示没有待推送的提交。 */
  ahead: number
  /** 落后上游的提交数；0 表示没有待合并的远端提交。 */
  behind: number
  /** 工作区是否存在待提交的改动（含未跟踪与冲突）；为 true 时分支名后加 `*`。 */
  pendingCommit: boolean
}

/** 项目树里的选中项。 */
export interface TreeSelection {
  /** 相对工作区根的路径；空串表示项目根。 */
  path: string
  /** 是否为目录；项目根按目录处理。 */
  directory: boolean
}

/**
 * 工作台里会决定顶部 Show Diff 动作对象的区域。
 *
 * 顶部工具栏没有自己的选中项，动作对象取「最后聚焦的区域」：文件区用项目树选中项，
 * 编辑区用活动文件，Git 面板用面板里选中的变更文件。
 */
export type IdeFocusArea = 'tree' | 'editor' | 'git'

/** Git 面板 Local Changes 里选中的变更文件。 */
export interface GitPanelSelection {
  /** 相对工作区根的路径。 */
  path: string
  /** 选中项是否来自已暂存分组：决定差异看索引区还是工作区。 */
  staged: boolean
}

/** 工作台对 feature 暴露的能力。feature 只能通过这些入口与外界交互。 */
export interface IdeServices {
  /** 当前会话的工作区根（绝对路径）；未绑定时为空串。 */
  readonly root: string
  /** 订阅工作区根变化。 */
  subscribeRoot(listener: () => void): () => void
  /** 打开文件（相对工作区根的路径），已打开时聚焦。 */
  openFile(path: string): void
  /** 打开差异视图。 */
  openDiff(source: DiffSource): void
  /** 打开内置页面。 */
  openPage(kind: 'settings'): void
  /** 打开冲突解决视图。 */
  openConflict(path: string): void
  /** 打开三栏合并浮动窗口，用于逐个冲突块取两侧内容；不占用编辑器标签。 */
  openMerge(path: string): void
  /** 当前活动文件（相对路径）；没有时为 null。 */
  activeFile(): string | null
  /** 订阅活动文件变化。 */
  subscribeActiveFile(listener: () => void): () => void
  /** 项目树里的选中项；没有选中时为 null。 */
  selection(): TreeSelection | null
  /** 更新项目树的选中项；由项目树在选择变化时写入，外壳据此判断能否对选中项执行操作。 */
  setSelection(selection: TreeSelection | null): void
  /** 订阅选中项变化。 */
  subscribeSelection(listener: () => void): () => void
  /**
   * 最后获得焦点的区域；null 表示还没进过任何区域，按文件区处理。
   *
   * 顶部工具栏按它决定 Show Diff 的动作对象，三种焦点各取各的选中项。
   */
  focusArea(): IdeFocusArea | null
  /** 更新焦点区域；由外壳在焦点落入带 `data-ide-area` 标记的容器时调用。 */
  setFocusArea(area: IdeFocusArea): void
  /** 订阅焦点区域变化。 */
  subscribeFocusArea(listener: () => void): () => void
  /** Git 面板中选中的变更文件；null 表示面板里没有选中项。 */
  gitPanelSelection(): GitPanelSelection | null
  /** 更新 Git 面板选中项；由 Git 面板写入，顶部 Show Diff 据此定位对象。 */
  setGitPanelSelection(selection: GitPanelSelection | null): void
  /** 订阅 Git 面板选中项变化。 */
  subscribeGitPanelSelection(listener: () => void): () => void
  /** 打开文件并跳到指定行（1 起）；由编辑器标签自行消费这次跳转请求。 */
  revealLine(path: string, line: number): void
  /** 订阅跳转请求；编辑器只认路径与自己一致的请求。 */
  subscribeRevealLine(listener: (path: string, line: number) => void): () => void
  /**
   * 取走某条路径的待跳转行号；只返回一次。
   *
   * 首次打开文件时编辑器还没挂载，同步广播会丢掉请求；编辑器内核就绪后用它补取。
   */
  consumePendingReveal(path: string): number | null
  /** 弹一条临时提示，几秒后自动消失；工作台里所有消息提示都走这里。 */
  toast(kind: ToastKind, message: string): void
  /** 订阅临时提示列表（外壳渲染右下角的提示层）。 */
  subscribeToasts(listener: () => void): () => void
  /** 当前临时提示列表。 */
  toasts(): IdeToast[]
  /** 关掉一条临时提示。 */
  dismissToast(id: number): void
  /** 全局设置。 */
  settings(): IdeSettingsView
  /** 保存设置补丁。 */
  updateSettings(patch: Partial<IdeSettingsView>): void
  /** 订阅设置变化。 */
  subscribeSettings(listener: () => void): () => void
  /** 弹窗几何信息的存取入口；右下角拖拽的尺寸与标题栏拖动的位置按标识记忆。 */
  readonly dialogSizes: DialogFrameStore
  /** Git 状态映射：相对路径 → 状态字母。 */
  gitStatus(): ReadonlyMap<string, string>
  /**
   * 当前分支与它相对上游的偏离数量。
   *
   * 与 `gitStatus` 出自同一次 `git status`，随同一份广播更新。分支名的显示方
   * （顶部工具栏）必须用它而不是自己跑 `git for-each-ref`：两条读法各算一次，
   * 一台机器上会出现「分支名已换、箭头还是旧的」这类半边更新的状态。
   */
  gitBranchInfo(): GitBranchInfo
  /**
   * 当前工作区是否为 Git 仓库。
   *
   * 状态还没读到过时按「是」返回：首帧就藏起 Git 入口会闪一下，
   * 而把非仓库误当成仓库最多是多显示一个图标，代价更小。
   */
  gitRepository(): boolean
  /** 被 .gitignore 忽略的路径集合；目录条目以 / 结尾。null 表示还没读到过。 */
  gitIgnored(): ReadonlySet<string> | null
  /** 订阅 Git 状态变化。 */
  subscribeGitStatus(listener: () => void): () => void
  /** 立即刷新 Git 状态。 */
  refreshGitStatus(): void
  /** 触发一次统一的「文件系统可能变了」广播。 */
  invalidate(path?: string): void
  /** 订阅文件系统变更广播。 */
  subscribeInvalidate(listener: (path?: string) => void): () => void
  /** 展开某个底部面板（终端、搜索…）。 */
  openBottomPanel(id: string): void
  /** 收起当前底部面板。 */
  closeBottomPanel(): void
  /** 切换到某个工具窗口。 */
  openToolWindow(id: string): void
  /** 在指针位置弹出右键菜单；新菜单直接替换旧菜单。 */
  openContextMenu(request: IdeContextMenuRequest): void
  /** 关闭当前右键菜单。 */
  closeContextMenu(): void
  /** 当前右键菜单；null 表示未打开。 */
  contextMenu(): IdeContextMenuRequest | null
  /** 订阅右键菜单变化。 */
  subscribeContextMenu(listener: () => void): () => void
  /** 打开运行面板并让它编辑指定配置。 */
  requestRunConfigEdit(id: string): void
  /** 打开运行面板并让它进入新建状态。 */
  requestRunConfigCreate(): void
  /** 取走待处理的配置意图；无待办时返回 null。 */
  consumeRunConfigIntent(): RunConfigIntent | null
  /** 订阅配置意图变化。 */
  subscribeRunConfigIntent(listener: () => void): () => void
  /**
   * 打开终端并切到指定目录（绝对路径）。
   *
   * 终端由 terminal feature 承载，项目树不直接依赖它：只能通过总线提出意图，
   * 由终端面板自行消费并执行 `cd`。
   */
  requestTerminalAt(path: string): void
  /** 取走待处理的开终端意图；无待办时返回 null。 */
  consumeTerminalAt(): string | null
  /** 订阅开终端意图。 */
  subscribeTerminalAt(listener: (path: string) => void): () => void
  /**
   * 打开 Git 面板并显示某个文件的提交历史。
   *
   * 历史页签由 git feature 自己创建与关闭：外壳只负责打开面板、把路径交出去，
   * 不认识页签的形态，否则「壳子零功能」的边界会被跨 feature 的界面细节打破。
   */
  requestFileHistory(path: string): void
  /** 取走待处理的文件历史意图；无待办时返回 null。 */
  consumeFileHistory(): string | null
  /** 订阅文件历史意图。 */
  subscribeFileHistory(listener: (path: string) => void): () => void
  /**
   * 打开 Git 面板并停在 Local Changes 页签。
   *
   * 面板页签由 git feature 记忆，外壳若只调 openBottomPanel，用户可能落到上次的
   * Log 页签上看不到变更列表；因此切页签同样以意图形式交给 git feature 自己落地。
   */
  requestGitLocalChanges(): void
  /** 取走待处理的 Local Changes 意图；无待办时返回 false。 */
  consumeGitLocalChanges(): boolean
  /** 订阅 Local Changes 意图。 */
  subscribeGitLocalChanges(listener: () => void): () => void
  /**
   * 由 Git 面板在挂载期间上报：当前是否停在 Local Changes 页签。
   *
   * 页签属于 git feature 的内部状态，外壳不认识，但状态栏的变更数量要靠它区分
   * 「再点收起」与「从别的页签切回变更列表」。
   */
  setGitLocalTabActive(active: boolean): void
  /** Git 面板当前是否停在 Local Changes 页签；面板未挂载时为 false。 */
  gitLocalTabActive(): boolean
  /**
   * 把文件或目录作为 @ 引用送进当前对话的输入框。
   *
   * 目标会话由外壳决定而不是由 feature 传入：对话页弹窗的渲染上下文固定在打开时
   * 的会话，用户切到别的对话后 feature 拿到的 sessionId 已经不是眼前的对话框，
   * 按它插入会落到已卸载的输入模型上。
   *
   * 插入由宿主 composer 完成，总线只转发结果：成功与否的提示文案属于各 feature
   * 自己的语言包，这里不返回可展示文本。
   */
  mentionInComposer(path: string, directory: boolean): ComposerMentionResult
  /**
   * 把文件的一段行范围作为 @ 引用送进当前对话的输入框。
   *
   * 宿主引用只有文件级语义，行号写进引用文本（`@path#L6-14`）；目标会话的取法与
   * `mentionInComposer` 相同，由外壳而非 feature 决定。
   * @param path 相对工作区根的路径
   * @param startLine 起始行（1 起）
   * @param endLine 结束行（1 起，含）
   */
  mentionRangeInComposer(path: string, startLine: number, endLine: number): ComposerMentionResult
}

/** 运行配置的跨组件意图：编辑某条，或新建一条。 */
export type RunConfigIntent = { kind: 'edit'; id: string } | { kind: 'create' }

/** 设置里客户端可见的字段（与宿主侧 IdeSettings 对应）。 */
export interface IdeSettingsView {
  /** 编辑器字号。 */
  fontSize: number
  /** 编辑器行距，相对字号的倍数。 */
  lineHeight: number
  /** 制表宽度。 */
  tabSize: number
  /** 是否自动保存。 */
  autoSave: boolean
  /** 自动保存的静止时长。 */
  autoSaveDelayMs: number
  /** 后台自动 fetch 的间隔（秒）；0 表示关闭。 */
  autoFetchSeconds: number
  /** 搜索排除 glob。 */
  searchExclude: string
  /** 终端默认 shell。 */
  terminalShell: string
  /** 工作台配色：跟随宿主、强制浅色或强制深色。 */
  theme: 'system' | 'light' | 'dark'
  /** 更新工程时远端改动进入当前分支的方式。 */
  updateProjectMode: UpdateProjectMode
  /** 更新工程时是否跳过方式选择对话框，直接按上次的选择执行。 */
  updateProjectSkipDialog: boolean
  /** 各弹窗拖拽后的尺寸与位置；键为弹窗标识。 */
  dialogSizes: Record<string, DialogFrame>
}

/** 更新工程的方式：合并进当前分支，或把当前分支变基到远端之上。 */
export type UpdateProjectMode = 'merge' | 'rebase'

/** feature 视图收到的 props。 */
export interface FeatureViewProps {
  /** 已绑定本 feature 前缀的翻译函数，组件内直接用 `title` 这类短 key。 */
  t: Translate
  /**
   * 外壳的根翻译函数（不带 feature 前缀）。
   *
   * 复用其它 feature 的共享组件时，被复用组件的文案属于它自己的命名空间；
   * 已绑定的 `t` 无法反解前缀，只能用根函数重新绑一次。
   */
  rootT: Translate
  /** 当前会话 id；承载面未绑定会话时是空串。 */
  sessionId: string
  /** 工作台服务总线。 */
  services: IdeServices
}

/** 编辑器区的标签类型：按地址认领内容并渲染。 */
export interface EditorContribution {
  /** 认领一个资源地址；返回 true 表示该地址由本类型渲染。 */
  canOpen(address: string): boolean
  /**
   * 渲染指定地址的内容。
   *
   * `source` 只对差异标签有值：外壳已经把差异源解析成标签身份，渲染器不必再
   * 从地址字符串里反序列化。`closeTab` 让正文自带的关闭入口能关掉当前标签。
   * `scopeKey` 是外壳当前的作用域键：需要跨承载面共享文档状态的编辑器（文件编辑器）
   * 用它定位共享池，其余编辑器用不到。
   */
  render: ComponentType<
    FeatureViewProps & { address: string; source?: DiffSource; closeTab(): void; scopeKey: string }
  >
}

/** feature 的槽位形态。 */
export type FeatureSlot = 'toolWindow' | 'bottomPanel' | 'editorTab' | 'statusBar' | 'service'

/**
 * 一条 IDE feature。
 *
 * 五个槽位字段互斥：
 *   toolWindow / bottomPanel  → view
 *   editorTab                 → editor
 *   statusBar                 → status
 *   service                   → host
 */
export interface IdeFeature {
  /** 唯一标识，同时作为语言 key 前缀与持久化 key，重复时只保留第一个。 */
  id: string
  /** 槽位形态，决定外壳从哪里读取组件。 */
  slot: FeatureSlot
  /** 本功能的中英文文案，外壳统一加 `<id>.` 前缀后注册。 */
  locales: LocaleDictionaries
  /** 排序权重，越小越靠前，默认 100，相同权重保持注册顺序。 */
  order?: number
  /** 工具条按钮与引导胶囊的图标；自带 SVG，不依赖宿主图标集。 */
  icon?: () => ReactNode
  /** toolWindow / bottomPanel 的主体。 */
  view?: ComponentType<FeatureViewProps>
  /**
   * 该视图所属的焦点区域。
   *
   * 外壳据此给面板容器打标记，从而知道焦点落在哪个区域，不需要认识具体 feature id；
   * 未声明时该面板不参与焦点判定。
   */
  focusArea?: IdeFocusArea
  /** editorTab 的贡献。 */
  editor?: EditorContribution
  /** statusBar 的条目。 */
  status?: ComponentType<FeatureViewProps>
  /** 宿主侧扩展（路由、进程、目录监听）。 */
  host?: FeatureHostExtension
  /** 默认占用的位置：`primary` 表示打开工作台时就显示。 */
  defaultActive?: boolean
  /** 容器宽度小于该阈值时仍然显示在工具条上（默认全部显示）。 */
  compactHidden?: boolean
  /**
   * 是否要求工作区是 Git 仓库。
   *
   * 非仓库工作区整块撤掉这类入口：点开只会是一串「不是仓库」的报错，
   * 外壳据此过滤底部面板按钮，不感知具体 feature id。
   */
  requiresRepository?: boolean
  /**
   * 是否隐藏外壳的底部面板标题栏。
   *
   * 像 Git 这样自带 IDEA 风格页签头部的面板需要整块头部空间；隐藏后由 feature
   * 自己渲染关闭入口，避免出现两条标题栏。
   */
  hideHeader?: boolean
}
