/**
 * 编辑器内核 chunk 的接口声明。
 *
 * 主 bundle 不打包 CodeMirror，只依赖这个类型；真实实现在 `editor-kernel.ts`，
 * 由 loader 在首次打开文件时下载。
 */
import type { SyntaxLines } from '../../common/syntax-highlight'

/** 编辑器内核的创建参数。 */
export interface EditorKernelOptions {
  /** 挂载点。 */
  parent: HTMLElement
  /** 文件路径，用于按扩展名挑选语法高亮。 */
  path: string
  /** 初始文档。 */
  doc: string
  /** 只读模式（超大文件降级时使用）。 */
  readOnly: boolean
  /** 字号（px）。 */
  fontSize: number
  /** 行距，相对字号的倍数。 */
  lineHeight: number
  /** 制表宽度。 */
  tabSize: number
  /** 文档变化回调。 */
  onChange(text: string): void
  /** 保存快捷键回调。 */
  onSave(): void
  /**
   * 滚动后回传顶部可见行号（1 起）。
   *
   * 同一份文档可能同时显示在多个承载面，滚动位置要靠这个回调汇总后再下发。
   */
  onScroll(topLine: number): void
}

/** 需要虚线框圈出的行区间：0 起、左闭右开。 */
export interface EditorMarkRange {
  /** 起始行。 */
  start: number
  /** 结束行（不含）。 */
  end: number
}

/** 编辑器的当前主选区；行号 1 起、闭区间。 */
export interface EditorSelectionRange {
  /** 选中的文本。 */
  text: string
  /** 起始行。 */
  startLine: number
  /** 结束行（含）。 */
  endLine: number
}

/** 编辑器内核实例。 */
export interface EditorKernel {
  /** 用新内容替换整个文档，不触发 onChange 的保存链路。 */
  setValue(text: string): void
  /** 读取当前文档。 */
  getValue(): string
  /**
   * 用其它承载面传来的文本更新文档。
   *
   * 与 `setValue` 的区别是只替换真正变化的那一段，光标与滚动位置不会被整篇替换
   * 打回开头——两面同时打开同一个文件时，用户正在看的位置不该被对面的输入拽走。
   * 按磁盘重新读取（自动保存后本实例也会收到失效广播）同样走这里，文本一致时不产生
   * 任何变更，光标因此停在原处。
   * 这次更新不会回传 `onChange`，避免两端互相回声。
   */
  applyText(text: string): void
  /** 读取当前主选区；没有选中文本时返回 null。 */
  getSelectionRange(): EditorSelectionRange | null
  /** 读取顶部可见行号（1 起）。 */
  getTopLine(): number
  /** 把指定行（1 起）滚到视口顶部。 */
  setTopLine(line: number): void
  /** 跳到指定行（1 起）并聚焦。 */
  revealLine(line: number): void
  /** 打开查找面板。 */
  openSearch(): void
  /** 更新只读状态。 */
  setReadOnly(readOnly: boolean): void
  /** 更新字号、行距与制表宽度。 */
  setMetrics(fontSize: number, lineHeight: number, tabSize: number): void
  /**
   * 更新三栏合并的标记。
   * @param ranges 已移入内容、需要虚线框 + 绿底圈出的行区间
   * @param slots 内容为空的位置（0 起行号），用一条线表示代码会插到这里
   */
  setMarks(ranges: EditorMarkRange[], slots: number[]): void
  /** 销毁编辑器。 */
  destroy(): void
}

/** chunk 的默认导出形态。 */
export interface EditorKernelModule {
  /** 创建内核。 */
  create(options: EditorKernelOptions): Promise<EditorKernel>
  /**
   * 对整篇文本做语法高亮，供差异视图按行取用。
   * @param path 文件路径，决定用哪种语言解析
   * @param text 文本
   * @returns 按行索引的语法片段；不支持的类型返回空数组
   */
  highlight(path: string, text: string): Promise<SyntaxLines>
}
