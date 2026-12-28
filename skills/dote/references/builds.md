# 构建与机密

`file()` 的 `source` 使用相对于声明文件的 URL。`content(ctx)` 返回文本或字节。`directory()` 使用源目录，或由 `build(ctx)` 返回暂存目录路径或 URL。构建发生在 Plan，受管目标保持原样。用 `ctx.tempDir()` 放可丢弃产物。

```ts
import { directory, git } from "@yunfi/dote"

const upstream = git("https://example.com/team/skills.git", { ref: "main" })

export const skills = directory("~/.agents/skills", {
	mode: "merge",
	async build(ctx) {
		return ctx.fetch(upstream)
	},
})
```

示例地址需要替换。若上游根目录还有插件清单、说明或其他内容，在构建中只选要部署的子目录。需要更名、补丁或拼装时复制到新的暂存目录，不修改缓存树。

固定来源使用 `{ commit: "完整提交 ID" }` 或 `{ tag: "不可变标签" }`。浮动来源使用 `{ ref: "main" }` 或 `{ version: "latest" }`，首次选择后复用本机记录，显式 `dote inputs update` 才刷新。两台机器可选择不同提交。缓存清空后按记录的提交取回，不会静默升级。子模块需要显式的独立输入。

`resolved` 是本机选择的版本，`applied` 是每个 Resource 成功使用的版本。刷新输入成功但部署失败时，两者可以不同。后续重试继续部署选定版本。Plan 和 `build` 不提交部署成功记录。

目录默认 `merge`，只读取源清单和上次部署成员。不要为共享的 skills 根目录使用 `exclusive`。撤回产物只会删除有创建证据且未被手改的文件。首次接管已有文件时，它不会因此变成 Dote 创建的文件。

`exclusive` 适合明确独占的小目录。它会比较整棵树，扫描不完整、超预算、读取失败或删除过多时阻塞。先审阅实际删除范围。未知链接类型用自定义 Resource 处理。

一个安装器写出多个兄弟目录时声明一个 Action。只有能在隔离输出位置运行的构建才能用文件差异预览。直接修改目标的安装命令放在 Apply，Plan 显示执行原因与未知变化。

模板源以 `.tmpl` 结尾，使用 Nunjucks。机密通过 `secret("op://vault/item/field")` 引用。Plan 会调用 1Password 并使用真实内容比较。同次 Apply 使用已经解析的产物。子命令失败、机密不可用或模板变量缺失时停止本批。

```jinja
export EXAMPLE_TOKEN={{ secret("op://vault/item/field") | shell }}
```

按目标格式使用 `shell`、`json` 或 `toml` filter。模板不使用 HTML 转义。机密留在内存与权限受限的目标文件中，避免放进日志、JSON、错误、报告、缓存或状态。自定义函数用 `ctx.secret()`，让文件 helper 记录敏感性。

`file()` 的 `sensitive: true` 可显式隐藏整份差异。受限权限通常为 `mode: "0600"`。当前字段管理会保存原值，敏感字段应使用整份模板文件管理。
