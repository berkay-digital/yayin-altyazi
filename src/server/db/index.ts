import path from "node:path"
import { PgPreparedQuery } from "drizzle-orm/pg-core"
import { drizzle as drizzlePg } from "drizzle-orm/postgres-js"
import { PostgresJsSession } from "drizzle-orm/postgres-js/session"
import { migrate as migratePg } from "drizzle-orm/postgres-js/migrator"
import postgres from "postgres"
import { databaseErrorCode, logFailure, withoutValues } from "../log"
import * as schema from "./schema"

const migrationsFolder = process.env.DRIZZLE_DIR ?? path.resolve(process.cwd(), "drizzle")

/** Node, driver and Postgres codes that mean "not reachable yet", such as while the database starts. */
const NOT_UP =
  /^(?:EADDRNOTAVAIL|ECONNREFUSED|ECONNRESET|ENOENT|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|CONNECT_TIMEOUT|CONNECTION_\w+|08\w{3}|57P0[123]|53300)$/

/**
 * Applies the migrations. After a server reboot the app can be up before the database, so connection
 * errors are tried again until it answers. Any other error (a broken migration) fails at once.
 */
async function migrateWhenUp(migrate: () => Promise<void>) {
  const started = Date.now()
  for (let attempt = 0; ; attempt++) {
    try {
      await migrate()
      if (attempt) console.log(`[db] ready after ${Math.round((Date.now() - started) / 1000)} s`)
      return
    } catch (error) {
      const code = databaseErrorCode(error)
      if (!code || !NOT_UP.test(code)) throw error
      if (attempt % 12 === 0) console.warn(`[db] not reachable (${code}), trying again`)
      await new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** attempt, 5_000)))
    }
  }
}

/** Runs on a connection of its own, without a time limit: a migration may take much longer than a request's queries. */
async function migrateOnce(url: string) {
  const client = postgres(url, { max: 1, connect_timeout: 5 })
  try {
    await migratePg(drizzlePg(client), { migrationsFolder })
  } finally {
    void client.end({ timeout: 5 }).catch(() => {})
  }
}

/**
 * Drizzle writes a failed query's values into the error's message, and libraries print that message (Better Auth
 * does). Every query of every driver goes through `queryWithCache`, and what starts and ends a transaction through
 * `transaction`, so the errors are cleaned there, before anyone sees them.
 */
function cleanQueryErrors() {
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

function createDb() {
  const url = process.env.DATABASE_URL
  if (url) {
    const client = postgres(url, {
      max: 10,
      connect_timeout: 5,
      // A database that goes silent without closing its connections would otherwise hold every request for as long
      // as TCP takes to notice, which can be many minutes. A query gets 5 s, waiting for a connection included; if
      // its cancel isn't answered in 2 s either, the connection is dropped and the next query opens a new one.
      query_timeout: 5,
      queue_timeout: 5,
      cancel_timeout: 2,
      // Seconds between reconnects. The default grows to 20 s, which would outlast a short database restart.
      backoff: (retries) => Math.min(0.1 * 2 ** retries, 2),
    })
    const db = drizzlePg(client, { schema })
    return { db, ready: migrateWhenUp(() => migrateOnce(url)) }
  }
  // Local development: in-process Postgres (PGlite) stored on disk.
  return createPglite()
}

function createPglite() {
  // Loaded lazily so production bundles never touch PGlite.
  const ready = (async () => {
    const { PGlite } = await import("@electric-sql/pglite")
    const { drizzle } = await import("drizzle-orm/pglite")
    const { migrate } = await import("drizzle-orm/pglite/migrator")
    const dir = process.env.PGLITE_DIR ?? path.resolve(process.cwd(), ".data/pglite")
    const fs = await import("node:fs")
    fs.mkdirSync(dir, { recursive: true })
    const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm")
    const client = new PGlite(dir, { extensions: { pg_trgm } })
    const pdb = drizzle(client, { schema })
    await migrate(pdb, { migrationsFolder })
    return pdb
  })()
  // Proxy so callers can use `db` synchronously and await `ready` once at startup.
  let inner: unknown
  ready.then(
    (d) => (inner = d),
    () => {}, // reported where the start is awaited
  )
  const db = new Proxy({} as ReturnType<typeof drizzlePg<typeof schema>>, {
    get(_t, prop) {
      if (!inner) throw new Error("Database not ready yet")
      return (inner as Record<string | symbol, unknown>)[prop]
    },
  })
  return { db, ready: ready.then(() => undefined) }
}

type Db = ReturnType<typeof drizzlePg<typeof schema>>

type State = { db: Db; ready: Promise<unknown>; status: "starting" | "ready" | "failed" }

function open(): State {
  cleanQueryErrors()
  const state = { ...createDb(), status: "starting" } as State
  state.ready.then(
    () => (state.status = "ready"),
    (error: unknown) => {
      state.status = "failed"
      logFailure("[db] start failed", error)
    },
  )
  return state
}

const g = globalThis as unknown as { __db?: State }
const state = (g.__db ??= open())

export const db = state.db

export class DatabaseNotReady extends Error {}

/** Resolves once the migrations are applied. Throws DatabaseNotReady after `maxWaitMs`, or when they failed for good. */
export async function dbReady(maxWaitMs = 5_000): Promise<void> {
  if (state.status === "ready") return
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DatabaseNotReady("database not ready")), maxWaitMs)
  })
  try {
    await Promise.race([state.ready, late])
  } catch {
    throw new DatabaseNotReady("database not ready")
  } finally {
    clearTimeout(timer)
  }
}

/** The start failed in a way that waiting won't fix, so only a new container (or a rollback) can. */
export const dbStartFailed = () => state.status === "failed"
export { schema }
