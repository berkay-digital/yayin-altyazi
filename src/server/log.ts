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

/**
 * Takes a failed query's values (session tokens, emails, subtitle lines) out of its error, in place. What is left
 * still says what went wrong and where: the SQL with its placeholders, the code, the constraint and the call stack.
 * Cleaning an error twice changes nothing more.
 */
export function withoutValues(error: unknown): unknown {
  for (const e of chain(error) as (Error & { query?: unknown; code?: unknown })[]) {
    const drizzle = "query" in e && e.message.startsWith("Failed query:")
    if (!drizzle && !("query" in e) && !("severity" in e)) continue
    // Read before the message changes: the stack repeats it, and may only be put together now.
    const { message: before, stack } = e
    if (drizzle) e.message = `Failed query: ${String(e.query)}`
    // Postgres quotes names in its messages, except for bad input (class 22), where it quotes the value. So does Node.
    else if (!("severity" in e) || String(e.code).startsWith("22")) e.message = before.replace(QUOTED, '"…"')
    const at = stack?.indexOf(before) ?? -1
    e.stack = `${e.name}: ${e.message}${at < 0 ? "" : stack!.slice(at + before.length)}`
    for (const field of VALUE_FIELDS) delete (e as unknown as Record<string, unknown>)[field]
  }
  return error
}

export function logFailure(what: string, error: unknown) {
  console.error(what, withoutValues(error))
}
