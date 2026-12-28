#!/usr/bin/env node
import { fork } from "node:child_process"
import { commandName, dispatch } from "./run.js"

const args = process.argv.slice(2)
if (args.includes("--json") && !process.send) {
	const child = fork(new URL("./bin.js", import.meta.url), args, {
		stdio: ["ignore", "ignore", "ignore", "ipc"],
	})
	let reported = false
	child.once("message", (result: Awaited<ReturnType<typeof dispatch>>) => {
		reported = true
		process.stdout.write(result.output + "\n")
		process.exitCode = result.code
	})
	child.once("exit", () => {
		if (!reported) {
			process.stdout.write(
				JSON.stringify({
					ok: false,
					command: commandName(args),
					error: { code: "CLI_EXIT", message: "Configuration process exited without a result" },
				}) + "\n",
			)
			process.exitCode = 1
		}
	})
} else {
	const result = await dispatch(args)
	if (args.includes("--json") && process.send) process.send(result)
	else
		(result.code === 1 ? process.stderr : process.stdout).write(
			result.output + (result.output.endsWith("\n") ? "" : "\n"),
		)
	process.exitCode = result.code
}
