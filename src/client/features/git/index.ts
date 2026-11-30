/**
 * Git feature 定义。
 *
 * 槽位为 bottomPanel：版本控制常驻下方面板，由左侧工具条下方的 Git 图标打开；
 * 面板自带 IDEA 风格头部（Git + Local Changes、Shelf、Log、Console、Remotes 五个
 * 常驻页签），因此对外壳隐藏默认标题栏。
 */
import type { IdeFeature } from '../../shell/contract'

import { GitPanel } from './GitPanel'
import { gitIcon } from './icons-vcs'
import { locales } from './locales'

/** 版本控制 feature。 */
const gitFeature: IdeFeature = {
  id: 'git',
  slot: 'bottomPanel',
  order: 60,
  icon: gitIcon,
  locales,
  view: GitPanel,
  // 焦点落在这里时，顶部 Show Diff 以面板里选中的变更文件为动作对象
  focusArea: 'git',
  // Git 自己渲染页签头部，外壳不再额外画标题栏
  hideHeader: true,
  // 非 Git 仓库时面板没有任何内容可展示，入口由外壳一并隐藏
  requiresRepository: true,
}

export default gitFeature
