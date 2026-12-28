import { chmodSync, lstatSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { createRequire } from "node:module"
import type { DatabaseSync } from "node:sqlite"
import lockfile from "proper-lockfile"
import { problem, type Environment, type State } from "@dote/core"
import { paths } from "./environment.js"

const require = createRequire(import.meta.url)
const schema = [
	"CREATE TABLE IF NOT EXISTS resource_state (scope TEXT,owner TEXT,key TEXT,value TEXT NOT NULL,PRIMARY KEY(scope,owner,key))",
	"CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY,scope TEXT NOT NULL,result TEXT NOT NULL)",
	"CREATE TABLE IF NOT EXISTS revision (scope TEXT PRIMARY KEY,v INTEGER NOT NULL)",
].join(";")

export function safeJSON(data: unknown, hide: (text: string) => string) {
	return JSON.stringify(data, (_key, value) => {
		if (typeof value === "string") return hide(value)
		if (value && typeof value === "object" && !Array.isArray(value)) {
			return Object.fromEntries(Object.entries(value).map(([key, item]) => [hide(key), item]))
		}
		return value
	})
}

export function store(env: Environment, hide: (text: string) => string) {
	const scope = JSON.stringify([env.repository, env.machine])
	let connection: DatabaseSync | undefined
	let writeDb: DatabaseSync | undefined
	let unlock: (() => void) | undefined

	function checkDatabase() {
		const file = lstatSync(paths.db, { throwIfNoEntry: false })
		if (file && (!file.isFile() || file.nlink !== 1))
			throw problem("INVALID_STATE_PATH", "Expected a regular, unlinked state database at " + paths.db)
		return file !== undefined
	}
	function open(readOnly: boolean) {
		const { DatabaseSync }: typeof import("node:sqlite") = require("node:sqlite")
		return new DatabaseSync(paths.db, { readOnly })
	}
	function read() {
		if (!connection && checkDatabase()) connection = open(true)
		return connection
	}
	function revision(db?: DatabaseSync) {
		return db?.prepare("SELECT v FROM revision WHERE scope=?").get(scope)?.v ?? 0
	}
	const start = revision(read())
	function writable() {
		if (!writeDb) throw problem("READ_ONLY", "State changes require Apply")
		return writeDb
	}
	function begin() {
		mkdirSync(dirname(paths.db), { recursive: true, mode: 0o700 })
		try {
			unlock = lockfile.lockSync(paths.db, { realpath: false, stale: 60_000 })
		} catch {
			throw problem("BUSY", "Another Dote operation holds the state lock")
		}
		checkDatabase()
		connection?.close()
		connection = undefined
		connection = open(false)
		chmodSync(paths.db, 0o600)
		connection.exec(schema)
		if (revision(connection) !== start)
			throw problem("STALE_STATE", "State changed while planning. Preview again")
		connection
			.prepare("INSERT INTO revision VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET v=v+1")
			.run(scope)
		writeDb = connection
	}
	function state(owner: string): State {
		return {
			get<T>(key: string): T | undefined {
				const row = read()
					?.prepare("SELECT value FROM resource_state WHERE scope=? AND owner=? AND key=?")
					.get(scope, owner, key)
				return typeof row?.value === "string" ? JSON.parse(row.value) : undefined
			},
			set(key, value) {
				const encoded = JSON.stringify(value)
				if (encoded === undefined) throw problem("INVALID_STATE", "State must be JSON serializable")
				if (safeJSON(value, hide) !== encoded || hide(key) !== key || hide(owner) !== owner)
					throw problem("SENSITIVE_STATE", "Cannot persist secret data")
				writable()
					.prepare("INSERT OR REPLACE INTO resource_state VALUES (?,?,?,?)")
					.run(scope, owner, key, encoded)
			},
			delete(key) {
				writable()
					.prepare("DELETE FROM resource_state WHERE scope=? AND owner=? AND key=?")
					.run(scope, owner, key)
			},
		}
	}
	function history() {
		return (
			read()?.prepare("SELECT id,result FROM runs WHERE scope=? ORDER BY id DESC").all(scope) ?? []
		).map((row) => ({ id: row.id, ...JSON.parse(String(row.result)) }))
	}
	function startRun(summary: unknown) {
		const id = writable()
			.prepare("INSERT INTO runs(scope,result) VALUES(?,?)")
			.run(scope, safeJSON(summary, hide)).lastInsertRowid
		return (result: unknown) =>
			writable().prepare("UPDATE runs SET result=? WHERE id=?").run(safeJSON(result, hide), id)
	}
	function close() {
		try {
			connection?.close()
		} finally {
			unlock?.()
		}
	}
	return { state, begin, history, startRun, close }
}
export type Store = ReturnType<typeof store>
