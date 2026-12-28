检查工作树和本机的差异

    dote status --json

检查所选资源及依赖，不推进基线。普通文件的 data.status 区分 equal、create、update、unbased、local 和 both。缺乏基线时，两端的 changed 标记均为 null。权限偏差另列。

若本机有未收录修改，先检查 diff。发生冲突时状态码为 2，仍会显示能完成预览的其他资源。
