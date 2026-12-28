import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
	chmodSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export const bin = fileURLToPath(new URL("../dist/dist/bin.js", import.meta.url))

export function put(path, content) {
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, content)
}
export const text = (p) => readFileSync(p, "utf8")

export function workspace(t) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "dote-cli-")))
	t.after(() => rmSync(base, { recursive: true, force: true }))
	const repo = join(base, "repository")
	const outside = join(base, "outside")
	mkdirSync(outside)
	function machine(name) {
		const home = join(base, name)
		const scripts = join(home, "bin")
		mkdirSync(scripts, { recursive: true })
		const env = {
			HOME: home,
			PATH: [scripts, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
			XDG_CONFIG_HOME: join(home, ".config"),
			XDG_CACHE_HOME: join(home, ".cache"),
			XDG_STATE_HOME: join(home, ".local", "state"),
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
			GIT_AUTHOR_NAME: "Test",
			GIT_COMMITTER_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.invalid",
			GIT_COMMITTER_EMAIL: "test@example.invalid",
			TMPDIR: base,
			NO_COLOR: "1",
		}
		function invoke(args, overrides = {}) {
			const result = spawnSync(process.execPath, [bin, ...args], {
				encoding: "utf8",
				cwd: outside,
				env,
				timeout: 18000,
				maxBuffer: 8 * 1024 * 1024,
				...overrides,
			})
			if (result.error) throw result.error
			return result
		}
		function run(args, status = 0) {
			const output = invoke([...args, "--json"])
			assert.equal(output.status, status, JSON.stringify({ args, ...output }))
			assert.equal(output.stdout.trim().split("\n").length, 1, output.stdout)
			const result = JSON.parse(output.stdout)
			assert.equal(result.ok, status === 0, output.stdout)
			return result
		}
		function executable(name, script) {
			const path = join(scripts, name)
			put(path, "#!/bin/sh\nset -eu\n" + script + "\n")
			chmodSync(path, 0o755)
			return path
		}
		function git(...args) {
			return execFileSync("git", args, {
				encoding: "utf8",
				cwd: repo,
				env,
				stdio: ["ignore", "pipe", "pipe"],
			}).trim()
		}
		function configure(data) {
			put(join(repo, "dote.ts"), data)
		}
		function init() {
			run(["init", repo, "--machine", name, "--yes"])
		}
		return {
			env,
			home,
			base,
			repo,
			scripts,
			invoke,
			run,
			executable,
			git,
			init,
			configure,
			db: join(env.XDG_STATE_HOME, "dote/state.db"),
			manifest: join(repo, "dote.files.json"),
		}
	}
	return { base, repo, machine }
}
