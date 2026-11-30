/**
 * 运行配置面板的中英文案。
 *
 * key 不带 feature 前缀，外壳注册时统一加 `run.`。
 */
import type { LocaleDictionaries } from '../../../common/locale'

export const locales: LocaleDictionaries = {
  zh: {
    // 左侧列下方按钮与底部面板标题的名称
    title: '启动器',
    // 未绑定工作区
    noSession: '当前会话还没有工作目录',
    // 新建配置按钮
    newConfig: '新建配置',
    // 编辑配置对话框标题
    editConfig: '编辑运行配置',
    // 重跑
    restart: '重新运行',
    // 停止
    stop: '停止',
    // 清空输出
    clear: '清空输出',
    // 没有配置时的空态
    noConfigs: '还没有运行配置',
    // 启动按钮
    start: '启动',
    // 编辑按钮
    edit: '编辑',
    // 删除按钮
    delete: '删除',
    // 配置名占位
    namePlaceholder: '配置名称，如 dev',
    // 命令占位
    commandPlaceholder: '命令，如 pnpm dev',
    // 取消
    cancel: '取消',
    // 保存
    save: '保存',
    // 右键菜单：打开 IDE 设置
    menuSettings: '设置…',
    // 输出工具条：滚动到末尾
    toolbarScrollToEnd: '滚动到末尾',
    // 输出工具条：更多操作
    toolbarMore: '更多操作',
    // 命令行前的复制按钮
    copyCommand: '复制运行命令',
    // 复制成功的通知
    copied: '已复制',
    // 复制失败的通知
    copyFailed: '复制失败',
  },
  en: {
    title: 'Run',
    noSession: 'This session has no working directory yet',
    newConfig: 'New configuration',
    editConfig: 'Edit run configuration',
    restart: 'Restart',
    stop: 'Stop',
    clear: 'Clear output',
    noConfigs: 'No run configuration yet',
    start: 'Start',
    edit: 'Edit',
    delete: 'Delete',
    namePlaceholder: 'Configuration name, e.g. dev',
    commandPlaceholder: 'Command, e.g. pnpm dev',
    cancel: 'Cancel',
    save: 'Save',
    menuSettings: 'Settings…',
    toolbarScrollToEnd: 'Scroll to End',
    toolbarMore: 'More Actions',
    copyCommand: 'Copy run command',
    copied: 'Copied to clipboard',
    copyFailed: 'Could not copy to clipboard',
  },
}
