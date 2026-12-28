import { Command } from "commander"
import { readFileSync } from "node:fs"
import { problem } from "@dote/core"
import { version } from "./environment.js"

function registry() {
	const cli = new Command("dote")
		.description("Plan and apply personal configuration")
		.helpOption(false)
		.exitOverride()
		.configureOutput({ writeOut() {}, writeErr() {} })
		.option("-h, --help", "show usage without loading the configuration")
		.option("--docs", "show offline documentation")
		.option("--json", "emit one JSON document without prompts")
		.option("-y, --yes", "approve the changes in this invocation")
		.option("-V, --version", "print the CLI version")
	cli
		.command("init [repository]")
		.description("Create or associate a configuration repository")
		.requiredOption("--machine <name>", "machine label for this installation")
	cli
		.command("add <path>")
		.description("Capture a plain file in the manifest")
		.option("--machine", "limit the new entry to this machine")
		.option("--source <path>", "relative source path in the repository")
		.option("--mode <octal>", "manage target permissions, e.g. 0600")
		.option("--dry-run", "preview capture and source relocations without writing")
	cli.command("re-add <path>").description("Capture local edits to an existing plain file")
	cli.command("status [selectors...]").description("Check sync direction, drift and unmet conditions")
	cli.command("check [selectors...]").description("Return an error if a selected condition is unmet")
	cli
		.command("plan [selectors...]")
		.description("Preview all selected changes and blockers")
		.option("--force", "preview overwriting local whole-file content conflicts")
	cli
		.command("diff [selectors...]")
		.description("Show deployment differences")
		.option("--force", "show differences for overwriting local whole-file content conflicts")
	cli
		.command("apply [selectors...]")
		.description("Plan again, verify and execute")
		.option("--force", "allow overwriting local whole-file content conflicts")
	cli.command("source <target>").description("Locate a source without running builds")
	cli.command("cat <target>").description("Render expected file contents with secrets withheld")
	cli.command("explain <target>").description("Inspect the selected resource, dependencies and inputs")
	cli
		.command("build [selectors...]")
		.description("Render and validate selected outputs without deployment")
	cli
		.command("inputs [args...]")
		.description("List inputs or refresh floating revisions with inputs update [ids...]")
	cli
		.command("actions")
		.description("List or run manual installations and actions")
		.option(
			"--run <id>",
			"run an explicit candidate, repeatable",
			(id: string, prior: string[]) => prior.concat(id),
			[],
		)
	cli
		.command("state")
		.description("Manage this machine's ownership records")
		.command("release <target> <pointer>")
		.description("Release an omitted field and preserve its current value")
	cli.command("history").description("Read this machine's history without running the repository")
	cli
		.command("skill [action] [destination]")
		.description("Show the bundled skill or install an explicit copy")
	for (const cmd of cli.commands) cmd.helpOption(false).configureHelp({ showGlobalOptions: true })
	return cli
}

export interface Options {
	json: boolean
	yes: boolean
	dryRun?: boolean
	force?: boolean
	machine?: string | boolean
	mode?: string
	source?: string
	run?: string[]
}
export type Request = { name: string; args: string[]; options: Options }
export type Report = {
	data: unknown
	text: string
	code?: number
	error?: { code: string; message: string }
}

export function parseArgs(args: string[]): Request | Report {
	const cli = registry()
	if (args.includes("--version") || args.includes("-V")) return { data: { version }, text: version }
	if (!args.length || args.some((a) => ["--help", "-h", "--docs"].includes(a)) || args[0] === "help") {
		const names = args.filter((a) => !a.startsWith("-") && a !== "help")
		const first = cli.commands.find((c) => c.name() === names[0])
		if (names.length && !first) throw problem("UNKNOWN_COMMAND", "Unknown command " + names[0])
		const command = first?.commands.find((c) => c.name() === names[1]) ?? first ?? cli
		let text = command.helpInformation().trimEnd()
		if (args.includes("--docs") && command !== cli) {
			const doc = command.name() === "release" ? "state" : command.name()
			text += "\n\n" + readFileSync(new URL("./docs/" + doc + ".md", import.meta.url), "utf8").trim()
		}
		return { data: { documentation: text }, text }
	}
	let request: Request | undefined
	for (const cmd of cli.commands.flatMap((cmd) => (cmd.commands.length ? cmd.commands : [cmd]))) {
		cmd.action(() => {
			const options = cmd.optsWithGlobals<Options>()
			request = {
				name: cmd.name(),
				args: cmd.args,
				options: { ...options, json: !!options.json, yes: !!options.yes },
			}
		})
	}
	cli.parse(args, { from: "user" })
	if (!request) throw problem("INVALID_USAGE", "Specify a command. See dote --help")
	return request
}
