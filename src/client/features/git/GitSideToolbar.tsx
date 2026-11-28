/**
 * Git 面板左侧的竖向工具栏。
 *
 * IDEA 的 Git 工具窗口在每个页签左侧都挂一条图标条，各页签的图标各不相同。
 * 图标条与面板同底色、不画边框：靠留白与图标分组表达层级，加边框会把工具栏
 * 从面板里「切」出来，和 IDEA 的观感不符。Remotes 页签的图标条改画在内容顶部
 * 横向排列（与 IDEA 的 Remotes 页签一致），因此没有用到这里。
 *
 * 这里只做展示与事件转发：按钮不持有状态，禁用的按钮保留位置并在提示里写明原因，
 * 避免点上去没有任何反应。
 */
import React, { Fragment, useRef } from 'react'

import { cn } from '../../../common/cn'

import { useIconTooltip } from './icon-tooltip'

/** 工具栏上的一项。 */
export interface GitToolbarItem {
  /** 稳定 id，同时作为 key。 */
  id: string
  /** 悬停提示。 */
  title: string
  /** 图标节点。 */
  icon: React.ReactNode
  /** 不可用的原因；有值时按钮禁用，并拼进悬停提示。 */
  unavailable?: string
  /** 与上一项之间画一条分隔线。 */
  separatorBefore?: boolean
  /** 是否为开关类按钮，且当前处于打开状态；打开时按钮高亮。 */
  active?: boolean
  /** 点击回调；下拉类按钮用事件定位菜单。 */
  onClick?(event: React.MouseEvent<HTMLButtonElement>): void
}

/** 竖向工具栏 props。 */
export interface GitSideToolbarProps {
  /** 无障碍名称，说明这组按钮属于哪个页签。 */
  label: string
  /** 按钮列表，按数组顺序从上往下排。 */
  items: GitToolbarItem[]
}

/**
 * 渲染竖向工具栏。
 * @param props 见 GitSideToolbarProps
 * @returns 一列图标按钮
 */
export function GitSideToolbar({ label, items }: GitSideToolbarProps): React.ReactElement {
  /** 工具栏容器；页签切走后它会被隐藏，提示据此收掉。 */
  const hostRef = useRef<HTMLDivElement>(null)
  /** 悬停提示；事件挂在包裹层上，禁用按钮同样能弹出。 */
  const tooltip = useIconTooltip(hostRef)

  return (
    <div
      ref={hostRef}
      role="toolbar"
      aria-label={label}
      className="flex w-[30px] shrink-0 flex-col items-center gap-px bg-surface1 py-1.5"
    >
      {items.map((item) => {
        const disabled = item.unavailable !== undefined

        /** 提示文案：禁用时把原因拼进去，与按钮的无障碍名一致。 */
        const text = disabled ? `${item.title} — ${item.unavailable}` : item.title

        return (
          <Fragment key={item.id}>
            {item.separatorBefore === true && <span aria-hidden="true" className="my-1.5 h-px w-4 bg-line1" />}

            {/* 包裹层接管鼠标事件：disabled 按钮自己不派发事件，提示会跟着失效 */}
            <span
              className="flex"
              onMouseEnter={(event) =>
                tooltip.show({ text, anchor: event.currentTarget.getBoundingClientRect(), side: 'right' })
              }
              onMouseLeave={tooltip.hide}
            >
              <button
                type="button"
                aria-label={text}
                aria-pressed={item.active}
                disabled={disabled}
                onClick={item.onClick}
                className={cn(
                  'flex h-7 w-[26px] items-center justify-center rounded transition-colors',
                  disabled
                    ? 'cursor-default text-secondary/40'
                    : item.active === true
                      ? // 打开状态用 IDEA 的中性灰圆角块：工具条高亮表示「这个开关正生效」，不是强调色
                        'bg-surface3 text-primary'
                      : 'text-secondary hover:bg-surface2 hover:text-primary',
                )}
              >
                {item.icon}
              </button>
            </span>
          </Fragment>
        )
      })}

      {tooltip.layer}
    </div>
  )
}
