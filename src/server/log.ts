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

/** Database errors repeat the query's values (subtitle lines, emails), so only their code and call stack are printed. */
export function logFailure(what: string, error: unknown) {
  if (!(error instanceof Error) || !chain(error).some((e) => "query" in e || "severity" in e)) return console.error(what, error)
  const stack = error.stack?.split("\n").filter((l) => /^\s+at /.test(l)) ?? []
  console.error([`${what}: database query failed (${databaseErrorCode(error) ?? "no code"})`, ...stack].join("\n"))
}
