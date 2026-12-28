import { PgPreparedQuery } from "drizzle-orm/pg-core"
import { PostgresJsSession } from "drizzle-orm/postgres-js/session"

/** The error and what caused it, outermost first. */
function chain(error: unknown): Error[] {
  const errors: Error[] = []
  for (let e = error; e instanceof Error && errors.length < 10; e = e.cause) errors.push(e)
  return errors
}

/** The first error code in the chain: Postgres (`57P03`), Node (`ECONNREFUSED`) or the driver (`CONNECT_TIMEOUT`). */
export function databaseErrorCode(error: unknown): string | undefined {
  return chain(error)
    .map((e) => (e as { code?: unknown }).code)
    .find((code) => typeof code === "string")
}

/** Where Drizzle, the drivers and Postgres put a query's values: parameters, or whole rows ("Key (email)=(...)"). */
const VALUE_FIELDS = ["params", "parameters", "args", "detail", "where"]
/** From the first quotation mark to the last. One set for both ends keeps it fast on any text. */
const QUOTED = /["'«»„“”‚‘’][\s\S]*["'«»„“”‚‘’]/

type Details = { query?: unknown; code?: unknown; statusCode?: unknown; error?: unknown }

/**
 * Takes the values (session tokens, emails, subtitle lines) out of the error of a failed query, a failed call to
 * Polar or unreadable JSON, in place. What is left still says what went wrong and where: the SQL with its
 * placeholders, the code, the constraint and the call stack. Cleaning an error twice changes nothing more.
 */
export function withoutValues(error: unknown): unknown {
  for (const e of chain(error) as (Error & Details)[]) {
    // Read before the message changes: the stack repeats it, and may only be put together now.
    const { message: before, stack } = e
    if ("query" in e && before.startsWith("Failed query:")) e.message = `Failed query: ${String(e.query)}`
    else if ("query" in e || "severity" in e) {
      // Postgres quotes names in its messages, except for bad input (class 22), where it quotes the value. So does Node.
      if (!("severity" in e) || String(e.code).startsWith("22")) e.message = before.replace(QUOTED, '"…"')
    } else if (e instanceof SyntaxError) e.message = before.replace(QUOTED, '"…"')
    else if ("statusCode" in e && before.startsWith("Polar API returned")) {
      // Polar's answer repeats what it refused.
      if ("error" in e) e.error = namesOnly(e.error)
      e.message = `${before.split(" - ", 1)[0]} - ${JSON.stringify(e.error) ?? "…"}`
    } else continue
    if (e.message !== before) {
      // The Postgres driver keeps only the first line of the message in the stack.
      const shown = stack?.includes(before) ? before : before.split("\n", 1)[0]!
      const calls = stack?.slice(stack.indexOf(shown) + shown.length) ?? ""
      e.stack = `${e.name}: ${e.message}${/^\n\s+at /.test(calls) ? calls : ""}`
    }
    for (const field of VALUE_FIELDS) delete (e as unknown as Record<string, unknown>)[field]
  }
  return error
}

/**
 * Drizzle writes a failed query's values into the error's message, and libraries print that message (Better Auth
 * does). Every query of every driver goes through `queryWithCache`, and what starts and ends a transaction through
 * `transaction`, so the errors are cleaned there, before anyone sees them.
 */
export function cleanQueryErrors() {
  const clean = (prototype: object, name: string) => {
    const methods = prototype as Record<string, (...args: unknown[]) => Promise<unknown>>
    const run = methods[name]
    if (typeof run !== "function") throw new Error(`Drizzle no longer has ${name}, so query errors would show their values`)
    methods[name] = async function (...args) {
      try {
        return await run.apply(this, args)
      } catch (error) {
        throw withoutValues(error)
      }
    }
  }
  clean(PgPreparedQuery.prototype, "queryWithCache")
  clean(PostgresJsSession.prototype, "transaction")
}

export function logFailure(what: string, error: unknown) {
  console.error(what, error instanceof Error ? forLog(error) : error)
}

/** What may be printed as it is, by the name it is logged under: names and kinds of things, never what users sent. */
const NAMES = new Set(
  "action connector errorCodes field hostname limit loc model operation operator reason status statusCode type".split(" "),
)

/** The same shape with every value left out, except single words and numbers under the names above. */
function namesOnly(value: unknown, name = "", depth = 0, seen = new Set<unknown>()): unknown {
  if (value === null || value === undefined || typeof value === "boolean") return value
  if (typeof value !== "object") return NAMES.has(name) && /^[\w.-]{1,60}$/.test(String(value)) ? value : "…"
  if (depth > 5 || seen.has(value) || ArrayBuffer.isView(value)) return "…"
  seen.add(value)
  if (value instanceof Error) return forLog(value, depth, seen)
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => namesOnly(item, name, depth + 1, seen))
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, namesOnly(item, key, depth + 1, seen)]))
}

/**
 * What to print of an error. Libraries hang more on theirs than the message: a sign-in state, an answer's body. Those
 * fields may still be needed, so this is a copy. The errors `withoutValues` knows are printed as they are.
 */
function forLog(error: Error, depth = 0, seen = new Set<unknown>([error])): Error {
  withoutValues(error)
  if ("query" in error || "severity" in error) return error
  const copy = new Error(error.message)
  copy.stack = error.stack
  Object.defineProperty(copy, "name", { value: error.name })
  if (error.cause) Object.defineProperty(copy, "cause", { value: namesOnly(error.cause, "", depth + 1, seen) })
  for (const [key, value] of Object.entries(error)) {
    // An error's code says what kind of failure it is.
    if (!["name", "message", "stack", "cause"].includes(key)) Object.assign(copy, { [key]: namesOnly(value, key === "code" ? "type" : key, depth + 1, seen) })
  }
  return copy
}

/** What a server's error answer (JSON) says went wrong, without what it repeats from the request. */
export function reasonIn(answer: string): string {
  try {
    return JSON.stringify(namesOnly(JSON.parse(answer)))
  } catch {
    return "…"
  }
}

/** Better Auth's own sentences. Some end in an address a visitor sent, of any length: only its host is kept. */
function cleanText(text: string): string {
  const start = text.slice(0, 2_000)
  const refused = /^(Invalid \w+: )([\s\S]*)$/.exec(start)
  if (refused) {
    const url = URL.parse(refused[2]!)
    return refused[1] + (url?.host ? `${url.protocol}//${url.host}` : "…")
  }
  return start.replace(/[?#][^\s"']+/g, "?…").replace(/(?<![^\s"'<>@])[^\s"'<>@]+@[^\s"'<>]+/g, "…@…")
}

/** Better Auth and its plugins log through this. They pass what they were working on: search values, ids, URLs. */
export const authLogger = {
  log(level: "debug" | "info" | "warn" | "error", ...parts: unknown[]) {
    const print = level === "error" ? console.error : level === "warn" ? console.warn : console.log
    const [first, ...others] = parts
    const message = typeof first === "string" ? cleanText(first) : namesOnly(first)
    const rest = others.map((part) => namesOnly(part))
    const label = `${level.toUpperCase()} [Better Auth]:`
    // In one piece, because an error report takes the first text as its note.
    if (typeof message === "string") print(`${label} ${message}`, ...rest)
    else print(label, message, ...rest)
  },
}
