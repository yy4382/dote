# 配置仓库

`dote init <repository> --machine <name>` 初始化或关联仓库。`--yes` 用于已经获准的非交互操作。已有仓库先检查入口、清单和源文件。不要为了采用示例目录结构移动已有配置。

配置仓库使用 ESM。`package.json` 的 `devDependencies` 声明精确的 `@yunfi/dote` API 版本，`tsconfig.json` 可以继承 `@yunfi/dote/tsconfig.json`。运行时执行的是本次启动的 CLI 中的实现，编辑器读取配置仓库安装的类型声明。额外第三方库仍由配置仓库安装。

```json
{
	"private": true,
	"type": "module",
	"devDependencies": { "@yunfi/dote": "0.2.0" }
}
```

## 管理 Dote 自己的 Skill

从 0.2.0 起，`init` 新建的 `dote.ts` 包含下面这条普通目录声明。当前 CLI 提供 `doteSkillSource`，配置仓库无需保存 Skill 副本或安装路径。

```ts
import { directory, doteSkillSource, type Resource } from "@yunfi/dote"

export default [
	directory("~/.agents/skills/dote", { source: doteSkillSource }),
] satisfies readonly Resource[]
```

`init` 不部署 Skill，也不重写已有入口。第一次部署或更新 CLI 后，用 `dote plan ~/.agents/skills/dote --json` 查看差异，获准后用 `dote apply ~/.agents/skills/dote --yes --json`。目录默认使用 `merge`，保留本机额外文件。已有同名文件内容不同时，先检查来源和本机改动。

已有仓库想采用这条声明时，把具名导入和资源加到原入口，确认 API 版本至少为 0.2.0，检查其他资源是否已经写入这些文件。需要改安装位置时直接改目标路径。删除声明会停止管理并保留本机副本。`dote skill install` 用于一次性复制，已声明的目标无需再安装。

## 收录文件

`dote add <target>` 复制现有普通文件并追加到 `dote.files.json`，默认对所有机器生效。`dote add --machine <target>` 限当前机器。先检查命令预览中的源路径和范围。机器筛选控制部署范围，Git 仍会把所有源文件分发到每台机器。

首次收录沿用 `add` 的默认布局。`~/.gitconfig` 存为 `managed/home/.gitconfig`，`/etc/example.conf` 存为 `managed/root/etc/example.conf`。`--machine` 只限制首次收录的部署范围，源路径不带机器名。只有需要自定义仓库相对路径时才传 `--source`。`re-add` 按清单里的 `source` 收回修改。

清单只接受 `target`、`source`、可选 `machines` 和可选 `mode`。源路径相对于清单文件，模式位使用八进制字符串。缺少清单等同于空数组。CLI 自动将筛选后的条目与 `dote.ts` 合并。

先检查当前仓库是否已有这个目标的映射。机器选择只取决于 `machines`。

- 共用时只扩展原条目的 `machines`，或移除这个字段让所有机器生效。保留原文件和路径，无需再运行 `add`。
- 独立维护时，先同步仓库，确认旧条目没有覆盖当前机器。假设 `mbp` 已用 `dote add --machine --mode 0644 ~/.zshrc` 收录第一份文件，再在 `desktop` 上运行同一命令。预览会列出第一份从 `managed/home/.zshrc` 移到机器目录的操作。核对两份来源和权限，确认后将清单和源文件一起纳入 Git。结果如下。

```json
[
	{
		"target": "~/.zshrc",
		"source": "managed/machines/mbp/home/.zshrc",
		"machines": ["mbp"],
		"mode": "0644"
	},
	{
		"target": "~/.zshrc",
		"source": "managed/machines/desktop/home/.zshrc",
		"machines": ["desktop"],
		"mode": "0644"
	}
]
```

自动化时先用 `dote add --machine --mode 0644 ~/.zshrc --dry-run --json` 检查 `data.mapping` 和 `data.relocations`。预览可能含文件全文，避免记录原始输出。核对移动目的地和新来源，尤其要检查当前机器未加载的 TypeScript 分支是否还引用旧路径。获准后去掉 `--dry-run` 并加 `--yes` 执行。

自动移动只适用于单机独用的默认源路径。自定义来源、旧版布局和多机共享的原文件保持原位。两份配置独立编辑时使用不同源路径。

增加模板、依赖或结构化字段时，把对应条目移到 TypeScript。同一次编辑移除旧清单条目，避免两个声明写同一目标。目标路径不变时，文件 Resource 的 ID 和本机基线沿用。

```ts
import { command, file, optional, type Resource } from "@yunfi/dote"

export const delta = command("delta", {
	onMissing: "manual",
	install: ["brew", "install", "git-delta"],
})

export const gitConfig = file("~/.gitconfig", {
	source: new URL("./git/.gitconfig", import.meta.url),
	dependsOn: [optional(delta)],
})

export default [gitConfig] satisfies readonly Resource[]
```

共享依赖只定义一次并导出同一个对象。相同 ID 的两个独立对象会报冲突。目录或模块只是 TypeScript 的组织方式，不需要单独登记。

`machine`、`platform`、`arch` 和 `vars` 可从公开包导入。机器名和本地变量来自 `~/.config/dote/config.toml`。少量文件内容差异可写在 Nunjucks 模板中，差异很大时在一个 `file()` 声明里选择不同源 URL。模板失去自动反向收录能力，选择前先考虑用户是否经常在目标处直接编辑。

`file()` 可以只管理结构化字段。JSONC 需要显式指定格式，键内的点保留为键的一部分。

```ts
import { file, remove } from "@yunfi/dote"

export const editor = file("~/.config/editor/settings.json", {
	format: "jsonc",
	fields: {
		"editor.fontSize": 14,
		telemetry: remove,
	},
})
```

数组整体管理。`remove` 声明该字段应不存在，`null` 是正常数据。以 `fields: true` 配合 `source` 或 `content` 时，源对象中的字段成为受管字段。遇到无法可靠保留的结构，先缩小管理范围或保留原工具管理。
