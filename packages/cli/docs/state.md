释放一个已经从声明中省略的字段

    dote state release ~/.codex/config.toml /features/example --yes --json

目标仍需由原来的字段资源管理。释放只删除该字段的接管记录，保留本机当前值。其他字段和资源保持原样。仍在声明、明确要求删除或没有接管记录的字段无法释放。

键路径使用 JSON Pointer。/editor.fontSize 是一个键。斜杠和波浪号分别写为 ~1 和 ~0。
