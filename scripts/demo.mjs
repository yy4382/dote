import { execFileSync } from "node:child_process"
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import assert from "node:assert/strict"

const root = resolve(import.meta.dirname, "..")
const cli = join(root, "dist/dist/bin.js")
const temp = realpathSync(mkdtempSync(join(tmpdir(), "dote-demo-")))
const repo = join(temp, "dotfiles")

try {
	cpSync(join(root, "examples/two-machines"), repo, {
		recursive: true,
		filter: (path) => !path.includes("/node_modules"),
	})
	for (const machine of ["desktop", "mbp"]) {
		const home = join(temp, machine)
		const editor = join(home, ".config/editor/settings.json")
		mkdirSync(dirname(editor), { recursive: true })
		writeFileSync(editor, '{\n  // Keep my local theme\n  "theme": "ocean"\n}\n')
		const env = { HOME: home, PATH: dirname(process.execPath), TMPDIR: temp, NO_COLOR: "1" }
		const run = (...args) =>
			execFileSync(process.execPath, [cli, ...args], { env, cwd: home, encoding: "utf8" }).trimEnd()

		console.log("\n── " + machine + " ──")
		run("init", repo, "--machine", machine, "--yes")
		console.log(run("plan"))
		assert(!existsSync(join(home, ".zshrc")))
		const applied = JSON.parse(run("apply", "--yes", "--json"))
		assert(applied.ok)
		assert.equal(existsSync(join(home, ".ssh/config")), machine === "mbp")
		assert(
			readFileSync(join(home, ".zshrc"), "utf8").includes(
				"EDITOR=" + (machine === "mbp" ? "vim" : "nvim"),
			),
		)
		assert(readFileSync(editor, "utf8").includes("// Keep my local theme"))
		const after = JSON.parse(run("plan", "--json"))
		assert(after.data.items.every((item) => ["ok", "warn"].includes(item.kind)))
		console.log("\n再次预览")
		console.log(run("status"))
	}
} finally {
	rmSync(temp, { recursive: true, force: true })
}
