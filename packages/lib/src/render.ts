import nunjucks from "nunjucks"
import { stringify } from "smol-toml"
import { problem, type Context } from "@dote/core"

export function trackedSecrets(ctx: Context) {
	let sensitive = false
	return {
		context: {
			...ctx,
			secret(ref: string) {
				sensitive = true
				return ctx.secret(ref)
			},
		},
		used: () => sensitive,
	}
}

export function render(template: string, ctx: Context) {
	const renderer = new nunjucks.Environment([], { autoescape: false, throwOnUndefined: true })
	renderer.addFilter("shell", (value) => "'" + String(value).replaceAll("'", "'\"'\"'") + "'")
	renderer.addFilter("toml", (value) =>
		stringify({ value })
			.trim()
			.replace(/^value\s*=\s*/, ""),
	)
	renderer.addFilter("json", (value) => JSON.stringify(value))
	try {
		const { machine, home, vars, platform, arch, secret } = ctx
		return Buffer.from(renderer.renderString(template, { machine, home, vars, platform, arch, secret }))
	} catch (error) {
		if (error instanceof Error && error.message.includes("SECRET_UNAVAILABLE"))
			throw problem("SECRET_UNAVAILABLE", "1Password could not resolve a secret")
		throw problem(
			"TEMPLATE_ERROR",
			"Cannot render template. Check syntax, variables, filters and secret access",
		)
	}
}
