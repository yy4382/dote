初始化或关联本机的配置仓库

    dote init ~/dotfiles --machine mbp

省略仓库路径时使用当前目录。机器名写入本机的 ~/.config/dote/config.toml。已有文件保持原样。若要切换机器或仓库，先编辑这份本机配置。

脚手架包含 package.json、tsconfig.json、dote.ts 和空清单 dote.files.json。命令不会安装依赖、提交 Git 或部署文件。只使用 Dote 和 Node 内置模块时，运行配置不依赖仓库里的 node_modules。

新建的 dote.ts 用 directory("~/.agents/skills/dote", { source: doteSkillSource }) 管理当前 CLI 随附的 Skill。init 只写声明。首次部署和升级后更新都用下面两条命令。

    dote plan ~/.agents/skills/dote
    dote apply ~/.agents/skills/dote

已有 dote.ts 会保留原内容。移除声明可停止管理，已部署的文件会保留。
