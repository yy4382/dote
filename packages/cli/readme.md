# Dote

Dote 在当前机器上预览和部署个人配置。Node.js 最低版本为 24.12.0。

按需运行可用 `npx @yunfi/dote --docs` 或 `pnpm dlx @yunfi/dote --docs`。经常使用时，用 `npm install -g @yunfi/dote` 或 `pnpm add -g @yunfi/dote` 安装后运行 `dote`。

```sh
dote --docs
dote init ~/dotfiles --machine desktop
dote add ~/.gitconfig
dote plan
dote apply
```

`init` 将仓库位置和机器名写到 `~/.config/dote/config.toml`。第二台机器先用 Git 克隆仓库，再运行 `dote init ~/dotfiles --machine mbp`。

`dote add ~/.gitconfig` 默认收录到 `managed/home/.gitconfig`，所有机器共用。首次收录时加 `--machine` 只在本机部署，源路径保持相同。源文件都会随 Git 同步。

要让新机器共用原文件，在 `dote.files.json` 里扩展原条目的 `machines` 即可。如果 `desktop` 和 `mbp` 需要各自的版本，先在 `desktop` 上用 `--machine` 收录，再在 `mbp` 拉取这次提交后对同一目标用 `--machine` 收录。Dote 会预览原文件的移动，确认后两份源文件分别位于 `managed/machines/desktop/home/.gitconfig` 和 `managed/machines/mbp/home/.gitconfig`。

新建的 `dote.ts` 默认通过 `directory("~/.agents/skills/dote", { source: doteSkillSource })` 管理随包提供的 Skill。`init` 保留已有入口。首次部署和后续更新都通过 `dote plan` 预览、`dote apply` 执行，来源随当前 CLI 版本变化。

在 HOME 里修改普通文件后，先用 `dote re-add ~/.gitconfig` 收录，提交后再拉取和合并。部署前运行 `dote plan`。如果两端都发生了独立改动，先用 `dote source ~/.gitconfig` 找到仓库版本，手工合并。

如果已决定舍弃本机修改，先用 `dote plan --force ~/.gitconfig` 核对文件增减行数和将执行的命令。需要查看正文时用 `dote diff --force ~/.gitconfig`。确认后执行 `dote apply --force ~/.gitconfig`。省略目标会选中全部资源。`--force` 只允许覆盖整份文件的内容冲突，仍需通过其他预检。

`dote.files.json` 保存普通文件映射，`dote.ts` 导出需要模板、构建逻辑或依赖的资源。每个目标文件只能有一个写入者。

```ts
import { command, directory, doteSkillSource, file, optional, type Resource } from "@yunfi/dote"

const delta = command("delta")

export default [
  directory("~/.agents/skills/dote", { source: doteSkillSource }),
  file("~/.zshrc", {
    source: new URL("./shell/zshrc.tmpl", import.meta.url),
    dependsOn: [optional(delta)],
  }),
] satisfies readonly Resource[]
```

只运行你信任的配置仓库。预览会加载 TypeScript、构建内容并按需解析 1Password 引用。自定义资源应把修改目标的操作放在 `apply` 回调中。

`dote <子命令> --docs` 提供离线说明。`dote actions` 列出手动安装和重跑项。`dote plan --json` 便于程序检查变更。`dote skill` 查看配套 Agent Skill，`dote skill install <目录>` 可将它复制到新目录。
