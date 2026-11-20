/**
 * 侧边栏会话行的 Git 同步标记注册。
 *
 * 宿主在会话行预留了 `sidebar.session.row.trailing` 行内插槽（标题与相对时间之后），
 * 只在该行渲染时挂载，因此这里只负责登记，数据的读取与缓存交给 `git-summary`。
 *
 * 该插槽由宿主的侧边栏工作区面板声明，侧边栏收起时不存在；`inject` 会在它就绪时
 * 执行工厂，收起再展开后重新注册，标记不会因此消失。
 */
import type { PluginContext } from '../../../types/plugin'

import { SidebarGitBadge } from './SidebarGitBadge'

/** 插槽内的占用者 id。 */
const ENTRY_ID = 'git-status'

/**
 * 注册侧边栏会话行的 Git 标记。
 * @param ctx 插件上下文
 * @param locale 插件文案命名空间；插槽组件据此拿到绑定好的 `t`
 */
export function registerSidebarGitBadge(ctx: PluginContext, locale: string): void {
  ctx.slots.inject('sidebar.session.row.trailing', () =>
    ctx.slots.register(
      { name: 'sidebar.session.row.trailing', id: ENTRY_ID, order: 100, locale },
      SidebarGitBadge,
    ),
  )
}
