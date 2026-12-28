export function problem(code: string, message: string, details?: unknown) {
	return Object.assign(new Error(message), { code, details })
}

export function isSerializable(value: unknown) {
	try {
		return (
			JSON.stringify(value, (_key, item) => {
				if (
					typeof item === "bigint" ||
					typeof item === "function" ||
					typeof item === "symbol" ||
					(typeof item === "number" && !Number.isFinite(item))
				)
					throw new TypeError()
				return item
			}) !== undefined
		)
	} catch {
		return false
	}
}

export function diagnostic(error: unknown) {
	const code =
		error instanceof Error && "code" in error && typeof error.code === "string"
			? error.code
			: "DOTE_ERROR"
	const message = error instanceof Error ? error.message : "Operation failed"
	const details = error instanceof Error && "details" in error ? error.details : undefined
	const pointer =
		error instanceof Error && "pointer" in error && typeof error.pointer === "string"
			? error.pointer
			: undefined
	return { code, message, details: isSerializable(details) ? details : undefined, pointer }
}
