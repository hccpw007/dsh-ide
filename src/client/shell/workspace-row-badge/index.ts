/**
 * 工作区（文件夹）行同步标记的注册入口。
 *
 * 宿主没有给工作区行预留内容插槽（详见 `dom-bridge` 的说明），因此这里在插件启动
 * 后直接接管 DOM 增强；侧边栏是否渲染由宿主决定，标记会随行的出现与消失自动跟进。
 */
import type { PluginContext, Translate } from '../../../types/plugin'

import { startWorkspaceRowBadge } from './dom-bridge'

/**
 * 启动工作区行的 Git 标记。
 * @param ctx 插件上下文
 * @param t 插件翻译函数
 */
export function registerWorkspaceRowBadge(ctx: PluginContext, t: Translate): void {
  ctx.effect(() => startWorkspaceRowBadge(ctx, t), 'dsh-ide: workspace row badge')
}
