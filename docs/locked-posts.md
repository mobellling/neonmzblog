# 上传加密文章

在私有 GitHub 仓库的 `main` 分支上传 `posts/文章名.md`。部署后，在私库 Actions 的 **Publish locked articles → Artifacts → reading-links** 下载文章地址和口令。将其中的 `/locked/…/` 拼在博客域名后即可分享。下载保留 7 天，手动运行该工作流可重新领取。

普通 Markdown 可以直接上传。标题默认取文件名，发布日期默认取该文件在 Git 中的首次提交日期。也可以使用博客原有的 Frontmatter，或设置 `password: "自定义口令"`。`draft: true` 的文章跳过发布。更新同一文件会沿用地址和自动口令；改名会生成新地址及口令。首版加密 HTML，文章内的媒体请引用已有的公开地址。

## 一次性设置

1. 在私库建立 `posts/`，将 [发布工作流](private-repo/publish.yml) 复制为 `.github/workflows/publish.yml`。公开博客仓库须已部署本功能到 `main`。
2. 在两个仓库的 **Settings → Secrets and variables → Actions** 配置下表。主密钥使用密码管理器生成的随机字符串（至少 32 字节），两处填同一值。更换主密钥会改变文章链接和自动口令。
3. 上传原稿。私库触发公开库的 Pages 工作流，公开库临时读取私库，在 Astro 渲染后加密整页，只发布构建产物。

| 仓库 | Secret | 值 |
| --- | --- | --- |
| 公开库 | `LOCKED_POSTS_REPO` | 私库的 `owner/repo` |
| 公开库 | `LOCKED_POSTS_TOKEN` | 仅对该私库授予 Contents 读取权限的细粒度 token |
| 私库 | `PUBLIC_BLOG_REPO` | 公开库的 `owner/repo` |
| 私库 | `PUBLIC_BLOG_TOKEN` | 仅对该公开库授予 Actions 写权限的细粒度 token |
| 两边 | `LOCKED_POSTS_KEY` | 派生链接和自动口令的主密钥 |

公开库缺少私库名或读取 token 时只构建公开内容。私库缺少公开库名或触发 token 时跳过重建通知。已配置的读取或加密操作失败会中止新部署。

## 本地预览

将 `LOCKED_POSTS_DIR` 设为私库 `posts` 的绝对路径，设置 `LOCKED_POSTS_KEY` 后执行 `pnpm build` 和 `pnpm preview`。如需领取本地测试口令，运行 `node scripts/locked-posts.mjs "<原稿目录>" "<仓库外的报告路径>"`。阅读页需要 HTTPS 或 localhost。SW 清单会公开不透明地址，读者仍需口令解锁。
