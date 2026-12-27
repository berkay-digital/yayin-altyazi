/** The first error code in the chain: Postgres (`57P03`), Node (`ECONNREFUSED`) or the driver (`CONNECT_TIMEOUT`). */
export function databaseErrorCode(error: unknown): string | undefined {
  for (let e = error; e instanceof Error; e = e.cause) {
    const { code } = e as { code?: unknown }
    if (typeof code === "string") return code
  }
}

/** Database errors repeat the query's values (subtitle lines, emails), so only their code and call stack are printed. */
export function logFailure(what: string, error: unknown) {
  if (!(error instanceof Error) || !("query" in error || "severity" in error)) return console.error(what, error)
  const stack = error.stack?.split("\n").filter((l) => /^\s+at /.test(l)) ?? []
  console.error([`${what}: database query failed (${databaseErrorCode(error) ?? "no code"})`, ...stack].join("\n"))
}
