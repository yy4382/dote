手动安装与重跑

    dote actions
    dote actions --json
    dote actions --run command:delta --run skills:asc --json

终端用方向键移动、空格多选、Enter 确认、q 退出。可安装区只列出当前有可用修复方式的项目。手动执行区保留允许重跑的动作。一次成功执行不能保证安装结果仍存在。

没有交互终端或使用 --json 时默认只列候选。--run 明确授权选择指定动作及依赖，可重复使用。仍需通过所选范围的完整预检。
