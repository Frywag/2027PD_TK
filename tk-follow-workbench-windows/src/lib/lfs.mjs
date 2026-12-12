// 仓库里的数据文件（品牌商品、匹配结果、skill 压缩包…）都走 Git LFS。
// 主机上没装 git-lfs、或者没跑 git lfs pull 时，磁盘上只有一个一百多字节的“指针”文本，读出来是 0 行。
// 这里把这种情况认出来，报清楚该在主机上做什么，而不是“导入 0 款”。
const POINTER_HEAD = 'version https://git-lfs.github.com/spec/v1';
export const LFS_PULL = 'git lfs pull --exclude="*.jpg,*.jpeg,*.png,*.webp,*.mp4"';

/** 内容是不是 Git LFS 指针（Buffer 或字符串都行，容忍 BOM）。 */
export function isLfsPointer(data) {
  if (data == null) return false;
  const head = Buffer.isBuffer(data) || data instanceof Uint8Array ? Buffer.from(data.subarray(0, 120)).toString('utf8') : String(data).slice(0, 120);
  return head.replace(/^﻿/, '').startsWith(POINTER_HEAD);
}

/** 给人看的处理办法。 */
export function lfsHint(name) {
  return `${name} 还是 Git LFS 指针，真文件没下载到主机上。在主机上确认装了 Git for Windows（自带 git-lfs，再运行一次 git lfs install），到仓库目录运行 ${LFS_PULL}（或重新双击 deploy/windows/安装并启动.bat），然后再点一次`;
}
