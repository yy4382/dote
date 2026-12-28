import { command, directory, file, machine, optional, platform, type Resource } from "@yunfi/dote"

const delta = command(
	"delta",
	platform === "darwin"
		? { onMissing: "manual", install: ["brew", "install", "git-delta"] }
		: { onMissing: "warn" },
)

export default [
	file("~/.gitconfig", {
		source: new URL("./git/gitconfig", import.meta.url),
		dependsOn: [optional(delta)],
	}),
	file("~/.zshrc", {
		source: new URL("./shell/zshrc.tmpl", import.meta.url),
		dependsOn: [optional(delta)],
	}),
	file("~/.config/editor/settings.json", {
		format: "jsonc",
		fields: { "editor.fontSize": machine === "mbp" ? 14 : 16 },
	}),
	directory("~/.agents/skills", {
		source: new URL("./skills/", import.meta.url),
	}),
] satisfies readonly Resource[]
