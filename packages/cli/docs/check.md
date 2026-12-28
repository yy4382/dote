检查未满足的条件

    dote check --json

与 plan 使用相同的依赖图。若有阻塞或未满足的 warn 条件，退出码为 2。正常的计划变更仍可通过检查。要判断是否需要部署，请检查 data.items 中的 kind。
