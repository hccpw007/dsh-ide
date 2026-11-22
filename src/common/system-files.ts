/**
 * 操作系统自己生成的系统文件判定。
 *
 * macOS 的 Finder 会在访问过的每个目录写一份 `.DS_Store`，接非原生文件系统（exFAT、
 * 网络卷）时还会为每个文件额外写一份 `._名称` 的 AppleDouble 伴生文件；Windows 在
 * 普通目录写 `desktop.ini`、在图片目录写 `Thumbs.db`。这些文件与项目内容无关，
 * 却几乎总会以「未跟踪文件」的身份占据 Git 变更列表，而项目自己的 .gitignore 往往
 * 不包含它们。
 *
 * 工作台在软件层面统一忽略：无论仓库有没有对应规则，它们都不计入变更列表、不参与
 * 搜索遍历，项目树里也按忽略项处理。判定放在 common 层，是为了让宿主侧 Git 状态与
 * 客户端项目树对「同一个文件是否系统文件」只有一个答案。
 */

/**
 * 按文件名判定的系统文件。
 *
 * 一律小写后比较：Windows 与 macOS 的默认文件系统都不区分大小写，`Thumbs.db` 与
 * `thumbs.db` 必须命中同一条规则。只收操作系统自己生成的固定名字——`build`、`dist`
 * 这类可能与源码同名的目录要不要忽略属项目自己的决定，不在这里代劳。
 */
const SYSTEM_FILE_NAMES: ReadonlySet<string> = new Set([
  // macOS：Finder 的目录视图设置、卷图标、Spotlight 与 Time Machine 的索引目录
  '.ds_store',
  '.volumeicon.icns',
  '.spotlight-v100',
  '.trashes',
  '.fseventsd',
  '.temporaryitems',
  // Windows：图片目录的缩略图缓存与目录的显示设置
  'thumbs.db',
  'ehthumbs.db',
  'desktop.ini',
])

/**
 * AppleDouble 伴生文件的前缀。
 *
 * macOS 在非原生文件系统上为每个文件多写一份 `._名称` 保存扩展属性与资源分支，
 * Finder 自身也对它们隐藏显示，这里保持同一口径。
 */
const APPLE_DOUBLE_PREFIX = '._'

/**
 * 判断路径是否指向操作系统生成的系统文件。
 *
 * 只看最后一段文件名：系统文件会出现在任意层级的目录里，按目录前缀判断既漏又慢。
 * @param relativePath 相对工作区根或仓库根的路径
 * @returns 是系统文件时返回 true
 */
export function isSystemFile(relativePath: string): boolean {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1).toLowerCase()

  return SYSTEM_FILE_NAMES.has(name) || name.startsWith(APPLE_DOUBLE_PREFIX)
}
