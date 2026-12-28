把原位修改写回已有的普通文件源

    dote status ~/.gitconfig
    dote re-add ~/.gitconfig

成功收录会更新本机内容基线。权限偏离只提醒，后续 apply 可单独修正。源文件和本机都改变时，先人工合并。建议先收录并提交本机变化，再用 Git 拉取远端修改。

模板、字段合并、生成物和目录成员无法自动反向转换。用 source 或 explain 定位声明。
