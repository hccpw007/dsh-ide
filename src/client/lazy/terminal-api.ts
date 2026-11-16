/**
 * 终端内核 chunk 的接口声明。
 *
 * 主 bundle 不打包 xterm，只依赖这个类型；真实实现在 `terminal-kernel.ts`。
 */

/** 终端主题：全部取自宿主主题令牌，跟随明暗切换。 */
export interface TerminalTheme {
  background: string
  foreground: string
  cursor: string
  selectionBackground: string
  /** ANSI 16 色；键名与 xterm 的 ITheme 一致，缺失的键由 xterm 默认色板补齐。 */
  ansi?: Record<string, string>
}

/** 创建终端的参数。 */
export interface TerminalKernelOptions {
  /** 挂载点。 */
  parent: HTMLElement
  /** 主题令牌值。 */
  theme: TerminalTheme
  /** 字号。 */
  fontSize: number
  /** 用户输入回调；只读模式不会触发。 */
  onData(data: string): void
  /** 尺寸变化回调。 */
  onResize(cols: number, rows: number): void
  /**
   * 滚动到顶部（不再处于底部）时回调。
   *
   * 运行面板据此暂停自动跟随：用户向上翻看历史时，新输出不该把视图拽回底部。
   */
  onScrolledUp?(): void
  /** 滚动回底部时回调；与 onScrolledUp 配对。 */
  onScrolledToBottom?(): void
  /**
   * 只读模式：不接受键盘输入。
   *
   * 运行面板的输出区照终端渲染（这样 ANSI 覆盖、进度条、颜色才与终端一致），
   * 但命令由运行面板自己的工具条控制，屏幕不该抢键盘焦点。
   */
  readOnly?: boolean
  /** 回滚行数上限；缺省用内核默认值。 */
  scrollback?: number
}

/** 终端内核实例。 */
export interface TerminalKernel {
  /**
   * 写入输出。
   * @param data 待写入文本
   * @param onRendered 渲染完成回调；滚动到底等操作必须等它，写入是异步的
   */
  write(data: string, onRendered?: () => void): void
  /** 清屏：清除屏幕内容与滚动历史，并把光标归位到左上角。 */
  clear(): void
  /** 按容器尺寸重算列行并回报。 */
  fit(): { cols: number; rows: number }
  /** 聚焦终端。 */
  focus(): void
  /** 设置字号并重绘；字号变化后字符度量随之改变，必须重新 fit。 */
  setFontSize(size: number): void
  /** 滚到底部。 */
  scrollToBottom(): void
  /** 读取当前选中的文本；没有选中时为空串。 */
  getSelection(): string
  /** 全选终端缓冲区内容。 */
  selectAll(): void
  /** 销毁终端并释放 DOM。 */
  destroy(): void
}

/** chunk 的默认导出形态。 */
export interface TerminalKernelModule {
  /** 创建终端。 */
  create(options: TerminalKernelOptions): TerminalKernel
}
