/**
 * 状态栏的后台任务进度。
 *
 * 复刻 IDEA 状态栏里的长任务提示：一段说明文字、一条不确定进度条、一个取消按钮。
 * 命令没有可量化的进度（git 的百分比输出会混在 stderr 里且随命令而异），因此进度
 * 条用循环滑动的滑块表达「仍在进行」，不假装百分比。
 *
 * 组件只管展示；任务的登记、取消与结束由 common/background-tasks 负责。
 */
import React from 'react'

/** 组件 props。 */
export interface TaskIndicatorProps {
  /** 任务说明，如 `Fetching…`。 */
  label: string
  /** 取消按钮的无障碍说明，由调用方按当前语言传入。 */
  cancelLabel: string
  /** 取消或收起进度。 */
  onCancel(): void
}

/**
 * 渲染一条后台任务进度。
 * @param props 见 TaskIndicatorProps
 * @returns 文字 + 进度条 + 取消按钮
 */
export function TaskIndicator({ label, cancelLabel, onCancel }: TaskIndicatorProps): React.ReactElement {
  return (
    <div className="flex shrink-0 items-center gap-2.5">
      {/* 任务说明：当前正在执行的后台命令 */}
      <span className="shrink-0 text-[12px] text-secondary">{label}</span>

      {/* 不确定进度条：滑块循环滑动，只表示命令还在跑 */}
      <span className="relative h-[5px] w-[170px] shrink-0 overflow-hidden rounded-full bg-line2">
        <span className="ide-task-bar absolute inset-y-0 left-0 w-2/5 rounded-full bg-actionblue" />
      </span>

      {/* 取消：终止命令并从状态栏撤下进度 */}
      <button
        type="button"
        title={cancelLabel}
        aria-label={cancelLabel}
        onClick={onCancel}
        className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-surface3 text-secondary hover:text-primary"
      >
        <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  )
}
