/**
 * Git 面板工具条的悬停提示。
 *
 * 原来靠按钮的原生 title：按钮一旦因为「没有选中项」而禁用，浏览器就不再给它派发
 * 鼠标事件，提示根本弹不出来——工具条里大多数按钮恰好是这个状态，用户悬停时看不到
 * 任何说明。这里自绘一层提示，并把鼠标事件挂在包裹按钮的元素上，禁用态同样能触发；
 * 可用的显示功能名，禁用的把原因一起显示。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

/** 悬停到弹出提示的延迟：太短会在鼠标划过整排图标时连续闪出。 */
const SHOW_DELAY_MS = 350

/** 提示浮层相对按钮的方向：竖排工具条放右侧，横向图标条放下方。 */
export type IconTooltipSide = 'right' | 'bottom'

/** 一条提示请求。 */
export interface IconTooltipRequest {
  /** 提示文案；禁用按钮已带上原因。 */
  text: string
  /** 被悬停按钮的视口矩形，用来把浮层贴到按钮旁边。 */
  anchor: DOMRect
  /** 浮层出现的方向。 */
  side: IconTooltipSide
}

/** 提示控制器。 */
export interface IconTooltipControl {
  /**
   * 鼠标移入按钮：延迟后弹出提示。
   * @param request 文案与定位
   */
  show(request: IconTooltipRequest): void
  /** 鼠标移出按钮：撤掉提示并取消尚未弹出的定时器。 */
  hide(): void
  /** 已就绪的浮层；没有要显示的内容时为 null。 */
  layer: React.ReactElement | null
}

/**
 * 浮层的挂载点。
 *
 * 主题令牌定义在工作台根节点上，挂到 body 后拿不到深色变量：实测 body 上是浅色
 * 默认值，提示会变成一块亮白卡片，与深色面板对不上。因此挂回工作台根节点。
 *
 * 页面上同时存在多个 `.dsh-ide-root`（聊天输入框的分支按钮浮层也带这个类），必须
 * 从工具条自身向上找最近的那个：问全页取第一个会挂到别的承载面里，弹窗模式下
 * 提示还会被弹窗层整个盖住，表现为「悬停没有任何反应」。
 * @param host 工具条容器
 * @returns 挂载节点；找不到工作台根时退回 body
 */
function portalHost(host: HTMLElement | null): Element {
  return host?.closest('.dsh-ide-root') ?? document.body
}

/**
 * 渲染提示浮层。
 * @param request 文案与定位
 * @returns 贴在被悬停按钮旁的深色小卡片
 */
function IconTooltipLayer({ request }: { request: IconTooltipRequest }): React.ReactElement {
  const { anchor, side, text } = request
  // 坐标由按钮的实时矩形算出，无法用类名表达，这里只能内联
  const style: React.CSSProperties =
    side === 'right'
      ? { left: anchor.right + 6, top: anchor.top + anchor.height / 2, transform: 'translateY(-50%)' }
      : { left: anchor.left, top: anchor.bottom + 6 }

  return (
    <div
      role="tooltip"
      style={style}
      className="pointer-events-none fixed z-[9999] whitespace-nowrap rounded-[4px] border border-[color:var(--ide-popup-border)] bg-[var(--ide-menu-bg)] px-2 py-1 text-[11px] leading-4 text-primary shadow-md"
    >
      {text}
    </div>
  )
}

/**
 * 构建工具条提示的控制器。
 * @param hostRef 工具条容器；用来发现「页签被隐藏」这种坐标已不可见的情况
 * @returns 显示、隐藏与浮层节点
 */
export function useIconTooltip(hostRef: React.RefObject<HTMLElement | null>): IconTooltipControl {
  const [shown, setShown] = useState<IconTooltipRequest | null>(null)
  const timer = useRef<number | null>(null)

  const hide = useCallback((): void => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }

    setShown(null)
  }, [])

  const show = useCallback((request: IconTooltipRequest): void => {
    // 掠过整排图标时只保留最后一个按钮的待弹出任务
    if (timer.current !== null) window.clearTimeout(timer.current)

    timer.current = window.setTimeout(() => {
      timer.current = null
      setShown(request)
    }, SHOW_DELAY_MS)
  }, [])

  // 切换页签会将工具条整体卸载，待弹出的定时器必须一并撤掉
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    [],
  )

  // 页签切走后工具条是 display:none 保活，浮层却还挂在原处；容器尺寸归零就收掉
  useEffect(() => {
    const host = hostRef.current
    if (host === null) return undefined

    const observer = new ResizeObserver(() => {
      if (host.clientWidth === 0 || host.clientHeight === 0) hide()
    })
    observer.observe(host)

    return () => observer.disconnect()
  }, [hide, hostRef])

  // 浮层按按钮的瞬时位置摆放：滚动或窗口尺寸变化后旧坐标已错，直接收掉
  useEffect(() => {
    if (shown === null) return undefined

    const hideOnMove = (): void => hide()
    window.addEventListener('scroll', hideOnMove, true)
    window.addEventListener('resize', hideOnMove)

    return () => {
      window.removeEventListener('scroll', hideOnMove, true)
      window.removeEventListener('resize', hideOnMove)
    }
  }, [hide, shown])

  // 面板自身有滚动与裁剪，浮层不能留在工具条里，统一挂到所属工作台根再按视口坐标定位
  const layer = shown === null ? null : createPortal(<IconTooltipLayer request={shown} />, portalHost(hostRef.current))

  return { show, hide, layer }
}
