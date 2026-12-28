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
const QUOTED = /["'«„“][\s\S]*["'»”“]/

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
  console.error(what, withoutValues(error))
}

/** What may be printed as it is, by the name it is logged under: names and kinds of things, never what users sent. */
const NAMES = new Set(
  "action connector error errorCodes field hostname limit loc model operation operator path provider providerId reason type".split(" "),
)

/** The same shape with every value left out, except single words and numbers under the names above. */
function namesOnly(value: unknown, name = "", depth = 0): unknown {
  if (value instanceof Error) return withoutValues(value)
  if (value === null || value === undefined || typeof value === "boolean") return value
  if (typeof value !== "object") return NAMES.has(name) && /^[\w.:/-]{1,80}$/.test(String(value)) ? value : "…"
  if (depth > 5) return "…"
  if (Array.isArray(value)) return value.map((item) => namesOnly(item, name, depth + 1))
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, namesOnly(item, key, depth + 1)]))
}

/** What a server's error answer (JSON) says went wrong, without what it repeats from the request. */
export function reasonIn(answer: string): string {
  try {
    return JSON.stringify(namesOnly(JSON.parse(answer)))
  } catch {
    return "…"
  }
}

/** Only the start of a text: some hold what a visitor sent, at any length, and the first pattern is slow on long ones. */
const cleanText = (text: string) =>
  text
    .slice(0, 2_000)
    .replace(/[^\s"'<>@]+@[^\s"'<>@]+/g, "…@…")
    .replace(/[?#][^\s"']+/g, "?…")

/** Better Auth and its plugins log through this. They pass what they were working on: search values, ids, URLs. */
export const authLogger = {
  log(level: "debug" | "info" | "warn" | "error", ...parts: unknown[]) {
    const print = level === "error" ? console.error : level === "warn" ? console.warn : console.log
    const [message, ...rest] = parts.map((part) => (typeof part === "string" ? cleanText(part) : namesOnly(part)))
    const label = `${level.toUpperCase()} [Better Auth]:`
    // In one piece, because an error report takes the first text as its note.
    if (typeof message === "string") print(`${label} ${message}`, ...rest)
    else print(label, message, ...rest)
  },
}
