import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { readFileSync } from "node:fs"
import { parse } from "smol-toml"
import { z } from "zod"
import { contains, expandPath, physicalPath, problem, type Environment } from "@dote/core"

const metadata = z
	.object({ name: z.string(), version: z.string() })
	.parse(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")))
export const packageName = metadata.name
export const version = metadata.version
export const doteSkillSource: URL = new URL("./skills/dote/", import.meta.url)
export const defaultSkillTarget = "~/.agents/skills/dote"
export const platform: string = process.platform
export const arch: string = process.arch
export const home = homedir()
export let machine: string
export let repository: string
export let vars: Readonly<Record<string, unknown>>

function xdg(path: string | undefined, ...fallback: string[]) {
	return path && isAbsolute(path) ? path : join(home, ...fallback)
}
export const paths = {
	config: join(xdg(process.env.XDG_CONFIG_HOME, ".config"), "dote", "config.toml"),
	db: join(xdg(process.env.XDG_STATE_HOME, ".local", "state"), "dote", "state.db"),
	cache: join(xdg(process.env.XDG_CACHE_HOME, ".cache"), "dote"),
}
export const reserved = [paths.config, dirname(paths.db), paths.cache]
export function checkLayout(repository: string) {
	for (const path of reserved) {
		const actual = physicalPath(path)
		if (contains(repository, actual) || contains(actual, repository)) {
			throw problem(
				"REPOSITORY_OVERLAP",
				"Keep Dote's local settings, state and cache outside the configuration repository: " + path,
			)
		}
	}
}
export const machineName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/)
const settings = z.object({
	repository: z.string().min(1),
	machine: machineName,
	vars: z.record(z.string(), z.unknown()).default({}),
})

export function environment(): Environment {
	let body
	try {
		body = readFileSync(paths.config, "utf8")
	} catch {
		throw problem(
			"NO_CONFIG",
			"Cannot read " + paths.config + ". Run dote init <repository> --machine <name>",
		)
	}
	try {
		const local = settings.parse(parse(body))
		machine = local.machine
		vars = Object.freeze(local.vars)
		repository = physicalPath(resolve(expandPath(local.repository, home)))
	} catch {
		throw problem("INVALID_SETTINGS", "Check repository, machine and vars in " + paths.config)
	}
	checkLayout(repository)
	return { home, machine, vars, repository, platform, arch }
}
