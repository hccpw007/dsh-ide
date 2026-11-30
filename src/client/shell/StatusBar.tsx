/**
 * 状态栏。
 *
 * 左侧是工作台标识、承载形态与当前文件路径面包屑，右侧是各 feature 贡献的条目
 * 与后台任务进度：git 的 fetch / push / checkout 执行期间在行尾显示进度条，点取消
 * 即终止命令。条目一律可点击，点了就跳到对应工具窗口；变更数量是开关，再点收起。
 */
import React, { useMemo, useSyncExternalStore } from 'react'

import { dismissTask, subscribeTasks, visibleTask } from '../../common/background-tasks'
import { cn } from '../../common/cn'
import { openIdeContextMenu } from '../../common/context-menu'
import { TaskIndicator } from '../../common/TaskIndicator'
import type { Translate } from '../../types/plugin'
import { fileIcon } from '../features/project-tree/file-icons'
import { folderIcon } from '../features/project-tree/icons'
import { statusBarFeatures } from '../features/registry'
import type { IdeFeature } from './contract'
import type { WorkbenchServices } from './services'

/** 状态栏 props。 */
export interface StatusBarProps {
  /** 当前会话 id；空串表示承载面未绑定会话。 */
  sessionId: string
  /** 承载形态，用于区分主区视图、右侧栏与对话页弹窗。 */
  surface: 'main' | 'sidebar' | 'dialog'
  /** 工作台服务总线。 */
  services: WorkbenchServices
  /** 外壳翻译函数。 */
  t: Translate
  /**
   * 点击变更数量：由外壳按 Git 面板当前是否展开决定打开还是收起。
   *
   * 状态栏不认识底部面板的布局，也不认识 Git 面板内部的页签，因此这里只转发点击。
   */
  onChangesClick(): void
}

/**
 * 订阅 Git 状态映射。
 * @param services 服务总线
 * @returns 当前映射
 */
function useGitStatus(services: WorkbenchServices): ReadonlyMap<string, string> {
  return useSyncExternalStore(
    (listener) => services.subscribeGitStatus(listener),
    () => services.gitStatus(),
    () => services.gitStatus(),
  )
}

/**
 * 订阅活动文件。
 * @param services 服务总线
 * @returns 活动文件相对路径
 */
function useActiveFile(services: WorkbenchServices): string | null {
  return useSyncExternalStore(
    (listener) => services.subscribeActiveFile(listener),
    () => services.activeFile(),
    () => services.activeFile(),
  )
}

/**
 * 订阅工作区根路径。
 * @param services 服务总线
 * @returns 工作区绝对路径；空串表示尚未绑定
 */
function useRoot(services: WorkbenchServices): string {
  return useSyncExternalStore(
    (listener) => services.subscribeRoot(listener),
    () => services.root,
    () => services.root,
  )
}

/**
 * 承载形态的状态栏文案。
 * @param surface 当前承载形态
 * @param t 外壳翻译函数
 * @returns 已翻译的形态名称
 */
function surfaceLabel(surface: StatusBarProps['surface'], t: Translate): string {
  if (surface === 'main') return t('shell.surfaceMain')
  if (surface === 'sidebar') return t('shell.surfaceSidebar')

  return t('shell.surfaceDialog')
}

/**
 * 渲染状态栏。
 * @param props 见 StatusBarProps
 * @returns 底部一条细状态栏
 */
export function StatusBar({ sessionId, surface, services, t, onChangesClick }: StatusBarProps): React.ReactElement {
  const gitStatus = useGitStatus(services)
  const activeFile = useActiveFile(services)
  const root = useRoot(services)
  // 后台任务：与界面状态无关的全局进度，直接订阅登记表而不是走服务总线
  const task = useSyncExternalStore(subscribeTasks, visibleTask, visibleTask)

  return (
    <div
      className="flex h-[22px] shrink-0 items-center gap-3 border-t border-line1 bg-surface1 px-2.5 text-[11px] text-secondary"
      // 状态栏右键：IDEA 只有显示/隐藏状态栏与设置两项
      onContextMenu={(event) => {
        if (event.defaultPrevented) return

        openIdeContextMenu(event, services, [
          { id: 'showStatusBar', label: t('shell.menuShowStatusBar') },
          {
            id: 'settings',
            label: t('shell.settings'),
            separatorBefore: true,
            run: () => services.openPage('settings'),
          },
        ])
      }}
    >
      {/* 工作台标识，说明当前这块区域是什么 */}
      <span className="shrink-0 text-primary">{t('shell.statusLabel')}</span>

      {/* 当前承载形态：主区视图、右侧栏或对话页弹窗 */}
      <span className="shrink-0">{surfaceLabel(surface, t)}</span>

      {/* 变更数量：点了打开底部 Git 面板的变更列表，再点收起 */}
      {gitStatus.size > 0 && (
        <button
          type="button"
          onClick={onChangesClick}
          className="shrink-0 bg-transparent px-1.5 py-px text-warn hover:underline"
        >
          {t('shell.changes')} {gitStatus.size}
        </button>
      )}

      {/* 当前活动文件的路径面包屑：工作区名 + 逐级目录 + 文件名，紧跟在左侧固定条目之后 */}
      {activeFile !== null && <FileBreadcrumb root={root} path={activeFile} />}

      {/* 没有打开文件时用弹性占位把右侧条目推到行尾；有文件时面包屑自己占满中段空闲宽度 */}
      {activeFile === null && <span className="flex-1" />}

      {/* 各 feature 贡献的状态条目 */}
      {statusBarFeatures.map((feature) => (
        <StatusItem
          key={feature.id}
          feature={feature}
          rootT={t}
          sessionId={sessionId}
          services={services}
        />
      ))}

      {/* 后台任务进度：git 网络命令与检出执行期间显示，点取消终止命令 */}
      {task !== null && (
        <TaskIndicator
          label={task.label}
          cancelLabel={t('shell.taskCancel')}
          onCancel={() => dismissTask(task.id)}
        />
      )}
    </div>
  )
}

/**
 * 当前文件的路径面包屑。
 *
 * 状态栏只有 22px 高，而路径通常远长于可用宽度，因此不再整块限宽，改为占满
 * 左侧固定条目之后的空闲宽度并按「文件优先」分配空间：工作区名与文件名不被压缩，
 * 中间目录按由远及近的顺序让位（越靠前的目录压缩权重越大）。靠左排列让路径紧跟
 * 「IDE / 承载形态」读下来，压缩到极限时仍是前面的目录先消失，文件名留在末尾。
 * @param props 工作区绝对路径与当前文件相对路径
 * @returns 面包屑
 */
function FileBreadcrumb({ root, path }: { root: string; path: string }): React.ReactElement {
  // 工作区名取根路径最后一段；根为空时用仓库图标占位，避免出现空节点
  const workspace = root.split('/').filter((part) => part !== '').pop() ?? ''
  const segments = path.split('/').filter((part) => part !== '')

  return (
    <span
      className="flex min-w-0 flex-1 items-center justify-start gap-1 overflow-hidden"
      title={path}
    >
      {/* 工作区名说明文件属于哪个项目，压缩权重排在所有目录之后 */}
      {workspace !== '' && (
        <span className="flex min-w-0 max-w-full items-center gap-1" style={{ flexShrink: 0.05 }}>
          {folderIcon(true)}
          <span className="truncate">{workspace}</span>
        </span>
      )}

      {segments.map((segment, index) => {
        const last = index === segments.length - 1

        return (
          <span
            key={`${index}:${segment}`}
            className="flex min-w-0 max-w-full items-center gap-1 overflow-hidden"
            // 压缩权重逐级递减，属于静态类表达不了的动态值：越靠前的目录越先让出宽度，
            // 文件名按 0.05 几乎不参与压缩，只有前面全部让空后才会自己截断
            style={{ flexShrink: last ? 0.05 : (segments.length - index) * 100 }}
          >
            <span className="shrink-0 opacity-50">›</span>

            {/* 只有文件名带类型图标，目录名保持纯文本，避免一行里图标过多 */}
            {last && <span className="flex shrink-0 items-center">{fileIcon(path)}</span>}

            <span className={cn('truncate', last ? 'text-primary' : '')}>{segment}</span>
          </span>
        )
      })}
    </span>
  )
}

/**
 * 单个状态栏条目。
 *
 * 翻译函数按 feature id 记忆化：内联 `(key) => t(...)` 每次渲染都是新函数，
 * 会让 feature 内部的 useCallback / memo 全部失效，状态栏随任一上层状态反复重建。
 * @param props 条目定义与外壳上下文
 * @returns 条目；该 feature 没有贡献状态栏时返回 null
 */
const StatusItem = React.memo(function StatusItem({
  feature,
  rootT,
  sessionId,
  services,
}: {
  feature: IdeFeature
  rootT: Translate
  sessionId: string
  services: WorkbenchServices
}): React.ReactElement | null {
  const translate = useMemo(() => (key: string) => rootT(`${feature.id}.${key}`), [feature.id, rootT])
  const Status = feature.status

  if (Status === undefined) return null

  return (
    <span className={cn('flex shrink-0 items-center')}>
      <Status t={translate} rootT={rootT} sessionId={sessionId} services={services} />
    </span>
  )
})
