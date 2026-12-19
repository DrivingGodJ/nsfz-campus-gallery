# NAS 主存储

审核应用的程序和 Git 工作区留在本机。NAS 上的 `nsfz-campus-gallery` 保存已提交的照片、私有原片、草稿、标注和恢复备份。

- 连接 NAS 后，编辑器在后台缓存全库缩略图和最近 12 张照片的展示图、预览图及深度图。浏览其他照片时按需读取。浏览器响应使用 `Cache-Control: no-store`。
- `.local/photo-cache/` 的上限为 2 GB（2,000,000,000 字节）。空间不足时先清理最久没用的大图，优先保留缩略图。升级时逐项核对旧下载清单、本地文件和 NAS 文件，有差异的副本保留在原处。
- 断开 NAS 后仍可浏览、导入、修改标注、生成深度图和移除照片。缺少展示图时显示已有缩略图。“保存到 NAS”变灰，重连后需手动点击保存。
- 修改随操作写入本机。切换照片或重启应用后可继续编辑。`.local/offline/` 单独保留待提交的记录、新原片及深度图，这些数据不计入 2 GB，也不会随缓存被清理。
- 点击“保存到 NAS”一次提交所有照片和建筑修改。未标完位置的新增照片保留为私有草稿。移除在保存前可以撤销，保存后 NAS 将其移出展示并保留原文件和恢复记录。其他设备改动了同一条记录时，保存会停止并保留本地修改。
- 上线是独立操作。先保存本地修改，再打开“上线”核对数量。如出现“登录 Cloudflare”，点击并在浏览器完成授权。点击“提交并上线”才会从 NAS 发布本次变更，无需下载完整图库。

首次启用前退出审核应用并连接 NAS，在源码目录运行：

```sh
node scripts/nas-primary-setup.mjs '/完整路径/审核应用工作区' --config '/完整路径/nas.json'
```

配置文件格式为 `{"archiveRoot":"/Volumes/工程/归档目录"}`。迁移只需一次：先同步并独立校验已有内容，再清理已核验的本地副本，最后记录 NAS 模式。中断或冲突时保留未完成的数据，不强制覆盖。

Cloudflare 的已有文件清单缓存在 NAS 的 `.local/media-hosting.json`。首次建立清单只读取在线文件头和 NAS 文件大小，不下载整套照片；以后直接复用清单。上传凭据通过已安装 Wrangler 的 `auth token --json` 读取，仅在进程内使用，不写入工程或日志。发布前需保持 Wrangler 已登录。

接口依据：[Cloudflare Static Assets Direct Upload](https://developers.cloudflare.com/workers/static-assets/direct-upload/)。
