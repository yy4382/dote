# 资源与依赖

`resource({ id, plan })` 定义一个管理意图。`targets`、`source`、`dependsOn` 和 `manual` 按需提供。`file()`、`directory()`、`command()`、`action()` 都返回同一种 Resource，使用同一个状态接口。

| 需要保证的条件 | 选择 |
| --- | --- |
| PATH 中存在某个命令，或版本符合范围 | `command()` |
| 某个 Homebrew formula 或 cask 已安装 | `brew.formula()` 或 `brew.cask()` |
| 按策略运行外部命令，具体文件变化未知 | `action()` |
| 检查宿主注册、创建链接或其他自定义条件 | `resource()` |

`command()` 默认只检查存在性。设置 `version` 时同时提供 `readVersion(bin)`，返回 semver 字符串。缺失由 `onMissing` 和 `install` 处理，版本不符由 `onMismatch` 和 `update` 处理。策略为 `warn`、`blocked`、`manual` 或 `auto`。安装或更新命令可用 argv 数组，也可用执行阶段回调。版本未知与版本不符是不同结果。

预览显示将执行的命令，部分参数会隐藏。不要把凭据直接写进 argv。用回调执行时，在动作标题或 `summary` 中说明用途。遇到无法预测文件变化的外部工具，保留命令和未知结果即可。不要在 Plan 中试跑安装器。`ctx.force` 不代表用户选择了手动操作。

`brew.formula("jq", { onMissing: "manual" })` 表达包管理意图。`command("jq")` 只关心 PATH 中是否能调用 jq。需要两者关联时显式写依赖。退出管理会保留软件。

`action()` 的 `when` 可为 `manual`、`always`、`once`、`{ changed: key }` 或返回布尔值的回调。手动选中可以重跑。`once` 和 `changed` 记录成功调用，用户事后删除产物不会自动触发重装。`report` 只报告结果，报告失败不会让成功的安装自动再跑一遍。

Plan 可以返回以下结果。

| 结果 | 含义 |
| --- | --- |
| `ok` | 当前条件已满足 |
| `warn` | 条件未满足，单独出现只提醒 |
| `skip` | 本次跳过，没有证明当前条件 |
| `blocked` | 本批执行停止 |
| `change` | 已知差异，提供 `apply` |
| `run` | 确定要执行，具体变化未知，提供 `apply` |

`change` 和 `run` 必须声明 `readiness`。`now` 表示当前已经可用，`afterApply` 表示执行后能验证，`unknown` 表示不能承诺。`afterApply` 的执行结果要返回 `verified: true` 才能放行必需下游。`warnings` 附带提醒，不改变就绪条件。

`dependsOn: [tool]` 是必需依赖，`optional(tool)` 允许缺失时走备用逻辑。Plan 中要调用上游工具时，先用 `readyNow(ctx.dependency(tool))` 检查当前可用性。正在计划安装的工具无法用于本次构建。可以先单独安装，再开始新一次部署。

`ctx.state.get()` 读取当前 Resource 的本机记录。只有执行回调收到的 `ApplyContext` 才有 `state.set()` 和 `state.delete()`。保存 JSON 数据，避免保存全文、机密或闭包。执行中断可能留下部分结果，下次先读取真实状态再决定操作。

下面的资源手动创建一个 skill 链接。它只在源目录存在且目标缺失时提供安装，已有其他内容会阻塞。它省略静态 `targets`，使用稳定 Resource ID 选择，Core 无法替它检查与其他写入者的目标冲突。

```ts
import { lstatSync, mkdirSync, readlinkSync, statSync, symlinkSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { resource } from "@yunfi/dote"

export const skillLink = resource({
	id: "link:claude:example-skill",
	manual: "install",
	plan(ctx) {
		const source = join(ctx.home, ".agents/skills/example-skill")
		const target = join(ctx.home, ".claude/skills/example-skill")
		const sourceReady = () => statSync(source, { throwIfNoEntry: false })?.isDirectory()
		const matches = () => {
			const entry = lstatSync(target, { throwIfNoEntry: false })
			return entry?.isSymbolicLink() && resolve(dirname(target), readlinkSync(target)) === source
		}
		if (!sourceReady()) return { kind: "blocked", summary: "源 skill 目录缺失" }
		if (matches()) return {
			kind: "ok",
			recheck() {
				if (!sourceReady() || !matches()) throw new Error("链接条件已变化，请重新预览")
			},
		}
		if (lstatSync(target, { throwIfNoEntry: false })) {
			return { kind: "blocked", summary: "目标已经存在，请先处理原内容" }
		}
		if (ctx.intent !== "manual") return { kind: "warn", summary: "可手动创建 skill 链接" }
		return {
			kind: "change",
			readiness: "afterApply",
			summary: "创建 Claude skill 链接",
			recheck() {
				if (!sourceReady() || lstatSync(target, { throwIfNoEntry: false })) {
					throw new Error("源或目标已变化，请重新预览")
				}
			},
			apply() {
				mkdirSync(dirname(target), { recursive: true })
				symlinkSync(source, target, "dir")
				return { verified: !!sourceReady() && !!matches() }
			},
		}
	},
})
```

若还需安装源 skill，让该资源依赖能够验证源目录的安装资源。只运行过一次的 Action 无法证明目录现在存在。
