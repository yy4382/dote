# Dote

用一个 Git 仓库维护几台机器的个人配置。普通文件原样保存，需要按机器选择或构建的内容写在 TypeScript 里。每次部署先建图，再预览整批操作。只要有一项阻塞，就不执行任何安装或目标写入。

## 安装

需要 Node.js 24.12.0 或更新版本。按需运行可用 `npx @yunfi/dote --docs` 或 `pnpm dlx @yunfi/dote --docs`。请写完整包名，避免 `npx dote` 找到其他同名包。

经常使用时可用 `npm install -g @yunfi/dote` 或 `pnpm add -g @yunfi/dote` 安装。安装后运行 `dote --docs`，或直接[接入自己的仓库](#接入自己的仓库)。

## 先在临时目录试一次

在 Dote 源码仓库里用 pnpm 运行演示。

```sh
pnpm install --frozen-lockfile
pnpm demo
```

演示把 [双机配置](examples/two-machines/dote.ts) 复制到临时目录，分别给 `desktop` 和 `mbp` 建立临时 HOME。它会展示预览、执行部署并检查第二次预览。两台机器共享 Git 和 shell 配置，只有 `mbp` 接收 SSH 配置。编辑器只接管一个字段，保留已有主题和注释。可选的 delta 缺失时只提醒。演示结束后自动清理。

```sh
pnpm dote --help
pnpm dote apply --docs
pnpm dote skill
```

## 使用本地构建

`pnpm test:pack` 构建并验证独立安装包，把通过测试的归档留在 `dist/`。归档包含 JavaScript、公开类型、tsconfig、命令文档和 Agent Skill。

```sh
pnpm test:pack
npx --offline --yes --package ./dist/*.tgz dote --docs
```

把这份 `.tgz` 复制到另一台机器就能使用，无需复制工具仓库。也可以在工具仓库里用 `npm install -g ./dist/*.tgz` 安装后运行 `dote`。只在项目中安装时，用 `pnpm exec dote` 或 `npx dote` 调用本地命令。npm 安装不会改动宿主的 skills 目录。

每次构建都会重建 `dist/`。只想打包时，`pnpm bundle` 会把归档写到仓库根目录。在工具仓库里运行已构建的 CLI 可直接用 `pnpm dote`。

## 接入自己的仓库

只加载你信任的配置仓库。Dote 会执行入口及其导入的 TypeScript 代码。构建和探测回调也会在预览时运行，应将写目标和安装软件的操作放在执行回调中。

```sh
dote init ~/dotfiles --machine desktop
dote add ~/.gitconfig
dote add --machine --mode 0600 ~/.ssh/config
dote plan
```

`init` 创建缺失的脚手架文件，把仓库位置和机器名写入 `~/.config/dote/config.toml`，不主动运行 Git。机器私有变量可以放在此文件的 `[vars]` 下。在第二台机器上，先用 Git 克隆配置仓库，再运行 `dote init ~/dotfiles --machine mbp`、`dote plan` 和 `dote apply`。

新生成的 `dote.ts` 默认用 `directory("~/.agents/skills/dote", { source: doteSkillSource })` 管理 Dote 自己的 Skill。来源是当前运行的 CLI。首次运行 `dote apply` 时才会部署，升级 CLI 后可以用 `dote plan ~/.agents/skills/dote` 预览更新。只管理这个子目录，保留其他 skills 和本机额外文件。已有 `dote.ts` 保持原样。若不想管理此 Skill，移除这条声明即可，已部署的文件会保留。

- CLI 自动读取 [dote.files.json](examples/two-machines/dote.files.json)。上面的两条 `add` 命令会分别写入 `managed/home/.gitconfig` 和 `managed/home/.ssh/config`。`--machine` 限制部署范围，其他机器仍能从 Git 看到源文件。
- `dote.ts` 默认导出资源数组。直接导入 `file`、`directory`、`command`、`brew`、`action`、`resource` 等函数。多个资源需要同一依赖时，复用同一个对象。每个文件只允许一个写入者。
- 配置仓库通过 `package.json` 声明精确 API 版本。运行时要求 CLI 主版本相同且版本不低于声明。入口、子模块和回调中的 `@yunfi/dote` 导入都使用当前 CLI。仅使用 Dote 与 Node 内置模块时，运行无需在配置仓库中安装依赖。
- 编辑器需要类型时，在配置仓库运行 `npm install` 或 `pnpm install`。使用本地归档时运行 `npm install --no-save --package-lock=false <归档绝对路径>`。保留脚手架里的精确版本。额外导入的第三方包由配置仓库安装。相对导入写明 `.ts`，使用 `import type`，配置代码须能由 Node 原生剥除类型。

## 同一个目标如何在多台机器上使用

第一次收录一个目标时，家目录下的文件放在 `managed/home/`，其他绝对路径放在 `managed/root/`，都保留原目录层级。即使加了 `--machine`，路径也不带机器名。部署范围由清单的 `machines` 决定。

假设已经在 `desktop` 上用 `--machine` 收录了 `~/.ssh/config`，现在 `mbp` 也要用这个路径。**先在 `mbp` 拉取包含这条映射的提交**。若两台机器各自在旧仓库里首次收录，都会写同一个默认路径，拉取时可能产生 Git 冲突。

- **共用一份时**，把原条目改为 `"machines": ["desktop", "mbp"]`，或删除 `machines` 让所有机器生效。源文件仍是 `managed/home/.ssh/config`，无需再次 `add`。
- **各自维护时**，在 `mbp` 上运行 `dote add --machine --mode 0600 ~/.ssh/config`。确认预览后，Dote 将原文件移到 `managed/machines/desktop/home/.ssh/config`，把本机文件收录到 `managed/machines/mbp/home/.ssh/config`，同时更新清单。将清单和两份源文件的变更一起提交。

可先用 `dote add --machine --mode 0600 ~/.ssh/config --dry-run` 查看收录和移动计划。若原条目已经包含新机器，先把它的范围缩小到仍共用原文件的机器。Dote 拒绝范围重叠的映射。

自动移动只适用于单机独用的默认源路径。其他机器仍共用的源文件留在原处。`--source` 可指定相对于仓库根目录的路径。自定义路径和旧版布局可继续使用，`re-add` 依照当前清单写回。

## 本机改动和 Git 合并

| 你刚做了什么 | 下一步 |
| --- | --- |
| 在 HOME 里改了普通文件 | `dote status`，然后 `dote re-add ~/.gitconfig` |
| 准备接收另一台机器的改动 | 在配置仓库提交本机修改，拉取并用 Git 合并 |
| 已经合并完，或者直接编辑了仓库源文件 | `dote plan ~/.gitconfig`，审阅后 `dote apply ~/.gitconfig` |
| 本机和仓库同时修改，或第一次接管时内容不同 | `dote source ~/.gitconfig` 定位来源，人工合并两端，再重新预览 |
| 已决定用仓库版本替换本机整份文件 | 先用 `dote plan --force ~/.gitconfig` 核对范围，确认可以丢弃本机改动后运行 `dote apply --force ~/.gitconfig` |
| 删掉了一个结构化字段声明，想保留有冲突的本机值 | `dote state release ~/.codex/config.toml /features/example` |

`re-add` 只适用于原样复制的普通文件。模板和生成物也有本地改动保护，修改应落在模板或生成代码里。删除整个资源声明后保留本机目标。`history` 可查询执行记录，不加载 TypeScript。跨资源操作没有整体回滚，执行中途失败时先查看已完成项，再重新预览。

`dote plan --force` 列出整批会写入的文件、可统计的增减行数和将执行的命令。要核对具体行，使用 `dote diff --force <目标>`。普通文件的旧注释可能含凭据，注意不要将正文放进公共日志。外部安装器的文件变化由安装器决定，Dote 不会代为试跑。

`--force` 允许覆盖本机整份文件的内容冲突，`--yes` 跳过交互确认。两者独立。执行前仍会重新规划，检查依赖、Git 冲突、字段和目录保护。指定目标时也会规划它的依赖。

## 如何选用资源

| 需求 | 写法和边界 |
| --- | --- |
| 整份文件 | `file` 指定 `source: new URL("./配置", import.meta.url)` 或 `content(ctx)`。`.tmpl` 用 Nunjucks 渲染，支持 `shell`、`json`、`toml` 过滤器 |
| 几个字段 | `fields` 支持 JSON、JSONC、TOML 和 YAML。对象按叶子管理，数组整体管理。`remove` 强制删除，省略原有声明会尝试恢复接管前的值。无法安全保留原数据的结构会阻塞 |
| 共享 skills 目录 | `directory` 接受源目录或 `build(ctx)`。默认 `merge` 只访问本次与上次的成员，只清理有创建记录且未改动的文件 |
| 独占小目录 | `mode: "exclusive"` 可能删除其他文件。默认最多 5,000 项、32 层、64 MiB、每次扫描 3 秒。空源清理、删除超过 100 项或超过一半文件会阻塞 |
| 外部来源 | `git` 和 `ctx.fetch` 支持固定提交、不可变标签、分支和 `latest`。浮动来源在本机首次选定后复用，运行 `dote inputs update` 刷新。私有 Git 源需要非交互访问，子模块须独立声明 |
| 工具和包 | `command` 检查 PATH 和可选的 semver 范围。`brew.formula` 与 `brew.cask` 检查包的安装状态。安装与版本更新策略可以分别设置 |
| 只能执行的安装器 | `action` 在预览里明确结果未知。`once` 与 `changed` 记录成功执行，不能证明产物目前仍在。`dote actions` 提供安装和重跑两组候选 |
| 自定义逻辑 | `resource({ id, plan })` 和内置 helper 使用同一协议。见[手动创建并验证 skill 符号链接](skills/dote/references/resources.md)。目录树只接受普通文件和目录 |

1Password 引用在 Plan 时通过 `op read` 解析。整份文件通过 `ctx.secret()` 或模板 `secret()` 取值时会隐藏差异并限制权限。不要把密钥写进清单、普通源文件、命令参数或自定义日志。字段恢复需要保存接管前的原值，敏感配置用整份文件模板。

本机基线、字段原值、输入版本和执行历史在 `~/.local/state/dote/state.db`，可丢弃缓存位于 `~/.cache/dote/`。支持 `XDG_CONFIG_HOME`、`XDG_STATE_HOME` 和 `XDG_CACHE_HOME`。清缓存不会重置本机选择的 Git 提交。

## 给 Agent 使用

```sh
dote plan --json
dote actions --json
dote apply ~/.gitconfig --yes --json
dote actions --run command:delta --json
```

`--json` 关闭交互，stdout 输出单份 JSON。`ok` 和 `command` 标识结果，`data.items` 给出计划，`data.outcomes` 给出逐项执行结果，失败时查看 `error`。退出码 `0` 表示命令完成，`2` 表示计划阻塞或 `check` 有未满足的条件，`1` 表示调用或执行失败。`--yes` 只确认已预览的写入。`actions --run` 明确选择要执行的候选，可重复传入多个 ID。

`dote <子命令> --docs` 提供离线说明。`dote skill` 查看[随包提供的 Skill](skills/dote/SKILL.md)，需要独立副本时，`dote skill install <目录>` 可一次性复制。使用默认脚手架时无需另行安装。已有目录不会被覆盖。

## 开发与验收

- [Core](packages/core/src) 定义 Resource 协议、依赖图、计划与执行。用 Graphlib 排序，用 Zod 校验外部输入。
- [Lib](packages/lib/src) 提供文件、目录、工具和构建 helper。结构化编辑使用 jsonc-parser、yaml、smol-toml 和 toml-eslint-parser。
- [CLI](packages/cli/src) 负责命令、模块加载、交互、输入与 SQLite。使用 Commander 和 Inquirer，发布时由 esbuild 和 Rollup 生成一个自包含包。

```sh
pnpm typecheck
pnpm format:check
pnpm test
pnpm test:pack
```

测试使用临时 HOME、独立 Git 仓库和替身程序。`test:pack` 验证 npm、pnpm、npx 和类型声明。更多背景见[设计与验收场景](docs/design.md)。

## 发布

更新 [CLI 版本](packages/cli/package.json) 并合入 `main`。在通过 [CI](.github/workflows/ci.yml) 的提交上发布正式 GitHub Release，标签须与包版本一致，格式为 `vX.Y.Z`。标记为预发布的 Release 只跑检查。单独推送标签不会触发发布。

[发布工作流](.github/workflows/publish.yml) 在该提交上重跑 CI，通过后用 OIDC 将测试过的 `npm-package` 归档发布到 npm。失败时先用 `npm view @yunfi/dote@<版本> version` 核实发布结果，已发布的版本无法覆盖。
