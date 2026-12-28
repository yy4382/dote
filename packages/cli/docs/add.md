收录普通文件

    dote add ~/.gitconfig
    dote add --machine --mode 0600 ~/.ssh/config

每次收录一个普通文件。默认保留目标的目录层级，家目录映射到 managed/home/，其他绝对路径映射到 managed/root/。

首次收录时，第一条命令写入 managed/home/.gitconfig，默认所有机器生效。第二条写入 managed/home/.ssh/config，只有当前机器生效。--mode 指定部署权限，收录不修改本机目标。

假设第二条命令在 desktop 执行。在 mbp 上先拉取这次提交。若两台机器在同步前各自首次收录，两份文件将使用同一路径，合并时可能冲突。

共用一份时，在 dote.files.json 原条目的 machines 中加上 mbp，或省略 machines 让所有机器生效。文件留在原处，无需再次 add。

各自维护时，在 mbp 上执行同一条带 --machine 的命令。确认预览后，Dote 移动第一份文件并收录第二份，同时更新清单。两个版本的路径分别为

    managed/machines/desktop/home/.ssh/config
    managed/machines/mbp/home/.ssh/config

若原条目已覆盖 mbp，先缩小原条目的部署范围，避免重复管理。

要在脚本中只预览收录和移动，可运行

    dote add --machine --mode 0600 ~/.ssh/config --dry-run --json

查看 data.mapping 和 data.relocations。--dry-run 不写入源文件、清单或基线。预览可能包含完整文件内容，避免把输出发到公共日志。

自动移动只适用于单机独用的默认源路径。自定义来源、旧版布局和仍由多台机器共用的来源保持原位。--source 可指定相对于仓库根目录的路径。re-add 沿用当前清单中的 source。要管理目录，请在 dote.ts 里使用 directory()。

确认前检查内容是否适合进入 Git。机器筛选只限制部署。目标范围重叠、已有源内容不同或源路径越界时停止。非交互写入需要 --yes。
