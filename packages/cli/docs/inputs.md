查看或刷新外部来源

    dote inputs --json
    dote inputs update
    dote inputs update <id> --yes --json

普通预览和部署复用本机已选定的提交。只在首次选择和显式更新时查询浮动来源。固定提交或不可变标签不会被更新命令替换。若选择了部分 ID，其他输入保持原样。

更新命令获取新提交并在确认后更新本机选择，不部署产物。刷新失败时仍使用原来的选择。
