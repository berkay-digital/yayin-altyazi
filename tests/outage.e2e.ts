import { spawn } from "node:child_process"
import { createServer, type Server } from "node:http"
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from "node:net"
import { PGlite } from "@electric-sql/pglite"
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm"
import { PostgresJsSession } from "drizzle-orm/postgres-js/session"
import { expect } from "e2e"
import { claudeRouter } from "../src/server/claude.ts"
import { authLogger, cleanQueryErrors, reasonIn, withoutValues } from "../src/server/log.ts"
import { PLAN_SLUG } from "../src/shared/settings.ts"
import { PASSWORD, test } from "./support/fixtures.ts"

/** What happens when something the app depends on is away: the server, its database or a Claude key. */

const listen = async (server: Server | TcpServer) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return (server.address() as AddressInfo).port
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(what: string, done: () => boolean | Promise<boolean>, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(200)
  }
}

test("a failed config poll leaves the overlay as it is", async ({ newAccount, links, app, screen, browser }) => {
  test.setTimeout(90_000)
  void newAccount
  await app.open(`/o/${links.overlayToken}?debug`)
  await expect(screen.getByText(/· OBS bağlantısı kurulamadı/)).toBeVisible({ timeout: 30_000 })

  // The overlay asks for its config every 8 s. Each kind of failure gets one poll.
  const answers = [
    { status: 500, contentType: "application/json", body: '{"status":500,"message":"HTTPError"}' },
    { status: 429, contentType: "text/plain", body: "rate_limited" },
    { status: 404, contentType: "text/plain", body: "404 page not found" },
  ]
  let polls = 0
  await browser.route(new RegExp(`/api/overlay/${links.overlayToken}$`), (route) => route.fulfill(answers[polls++ % answers.length]!))
  await until("three polls", () => polls > answers.length, 60_000)

  await expect(screen.getByText(/· OBS bağlantısı kurulamadı/)).toBeVisible()
  await expect(screen.getByText("Bir şeyler ters gitti.")).toHaveCount(0)
})

test("a crash in the overlay stays invisible and the page starts over", async ({ newAccount, links, app, screen, browser }) => {
  test.setTimeout(90_000)
  void newAccount
  const config = new RegExp(`/api/overlay/${links.overlayToken}$`)
  let broken = 0
  // Settings without a style crash the page. Only the first load gets them.
  await browser.route(config, (route) => {
    if (broken++) return route.continue()
    return route.fulfill({ status: 200, contentType: "application/json", body: '{"settings":{"obs":{}},"entitlement":{"active":true}}' })
  })
  await app.open(`/o/${links.overlayToken}?debug`)
  await until("the broken config", () => broken > 0)
  await sleep(1_000)
  expect(await browser.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgba(0, 0, 0, 0)")
  await expect(screen.getByText("Bir şeyler ters gitti.")).toHaveCount(0)
  await expect(screen.getByText(/· OBS bağlantısı kurulamadı/)).toBeVisible({ timeout: 45_000 })
})

test("the phone view connects again after an error answer", async ({ newAccount, links, app, screen, browser }) => {
  test.setTimeout(60_000)
  void newAccount
  let calls = 0
  await browser.route(new RegExp(`/api/live/${links.viewToken}$`), (route) =>
    calls++ ? route.continue() : route.fulfill({ status: 503, contentType: "text/plain", body: "unavailable" }),
  )
  await app.open(`/v/${links.viewToken}`)
  await expect(screen.getByText(/· canlı$/)).toBeVisible({ timeout: 30_000 })
  expect(calls).toBe(2)
})

/** Starts the built app a second time, on a free port and with the given database, for as long as `check` runs. */
async function withApp(
  databaseUrl: string,
  check: (base: string, output: () => string) => Promise<void>,
  { args = [], env = {} }: { args?: string[]; env?: Record<string, string> } = {},
) {
  const probe = createTcpServer()
  const port = await listen(probe)
  await new Promise((resolve) => probe.close(resolve))
  const base = `http://127.0.0.1:${port}`
  let output = ""
  const server = spawn(process.execPath, [...args, ".output/server/index.mjs"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(port),
      BETTER_AUTH_URL: base,
      BETTER_AUTH_SECRET: "e2e-only-secret-e2e-only-secret-0000",
      DATABASE_URL: databaseUrl,
      // Never called here, only needed for a healthy /api/health.
      AI_BASE_URL: "http://127.0.0.1:9/v1",
      AI_API_KEY: "e2e",
      AI_MODEL: "mock",
      ...env,
    },
  })
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => (output += chunk))
  try {
    await until("the app", () => fetch(`${base}/api/up`).then((r) => r.ok, () => false))
    await check(base, () => output)
  } finally {
    server.kill("SIGKILL")
  }
}

/** While the database is away, the app says so, and overlay pages get an answer they can't take for their config. */
async function expectNoDatabase(base: string) {
  const [health, config] = await Promise.all([fetch(`${base}/api/health`), fetch(`${base}/api/overlay/some-token`)])
  expect(health.status).toBe(503)
  expect(await health.json()).toMatchObject({ ok: false, db: false })
  // Not JSON: overlay pages from before an update would take it for their config.
  expect(config.status).toBe(503)
  expect(config.headers.get("content-type")).toContain("text/plain")
  expect((await fetch(`${base}/api/up`)).status).toBe(200)
}

test("the app starts and answers while its database is away", async ({ request }) => {
  test.setTimeout(60_000)
  // A port nothing listens on.
  const probe = createTcpServer()
  const dbPort = await listen(probe)
  await new Promise((resolve) => probe.close(resolve))

  await withApp(`postgres://e2e:e2e@127.0.0.1:${dbPort}/e2e`, async (base) => {
    expect(await request.get(`${base}/`)).toBeOK()
    await expectNoDatabase(base)
  })
})

/** The embedded database behind a socket. Silent means that connections stay open but get no answer. */
async function withDatabase(check: (url: string, pg: PGlite, silence: (on: boolean) => void) => Promise<void>) {
  const pg = await PGlite.create({ extensions: { pg_trgm } })
  let silent = false
  const sockets = new Set<Socket>()
  const server = createTcpServer((socket) => {
    sockets.add(socket)
    socket.on("error", () => {})
    socket.on("data", async (message) => {
      if (silent) return
      try {
        const answer = await pg.execProtocolRaw(message)
        if (!silent && !socket.destroyed) socket.write(answer)
      } catch {
        // A cancel request, which this database doesn't take, or the end of the test.
        socket.destroy()
      }
    })
  })
  const port = await listen(server)
  try {
    // All connections share one session here, so named prepared statements would clash.
    await check(`postgres://postgres:postgres@127.0.0.1:${port}/postgres?prepare=false`, pg, (on) => (silent = on))
  } finally {
    for (const socket of sockets) socket.destroy()
    server.close()
    await pg.close()
  }
}

test("a database that goes silent doesn't hold requests, and the app recovers by itself", async () => {
  test.setTimeout(90_000)
  await withDatabase((url, _pg, silence) =>
    withApp(url, async (base) => {
      const healthy = () => fetch(`${base}/api/health`).then((r) => r.ok)
      await until("the database", healthy)
      expect((await fetch(`${base}/api/overlay/some-token`)).status).toBe(404)

      silence(true)
      const started = Date.now()
      await expectNoDatabase(base)
      expect(Date.now() - started).toBeLessThan(12_000)

      silence(false)
      await until("the database to be back", healthy)
      expect((await fetch(`${base}/api/overlay/some-token`)).status).toBe(404)
    }),
  )
})

/** Polar and the translation backend, refusing everything. Like real ones, they repeat what they were sent. */
const REFUSING = `const real = globalThis.fetch
globalThis.fetch = (url, init) => {
  if (!String(url).startsWith("https:")) return real(url, init)
  const input = String(url) + " " + init?.body
  const detail = [{ type: "value_error", loc: ["body", "customer_email"], msg: "not valid: " + input, input }]
  return Promise.resolve(Response.json({ error: "RequestValidationError", detail }, { status: 422 }))
}`

test("failed queries and calls are logged without their values", async () => {
  test.setTimeout(60_000)
  await withDatabase((url, pg) =>
    withApp(url, async (base, output) => {
      await until("the database", () => fetch(`${base}/api/health`).then((r) => r.ok))
      const email = "log-values@example.test"
      const post = (path: string, cookie = "") =>
        fetch(`${base}/api/auth/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: base, "x-forwarded-for": "10.1.2.3", cookie },
          body: JSON.stringify(cookie ? { slug: PLAN_SLUG } : { email, password: PASSWORD, name: "Log Values" }),
        })
      const signUp = await post("sign-up/email")
      expect(signUp.status).toBe(200)
      const { user, token } = (await signUp.json()) as { user: { id: string }; token: string }
      const cookie = signUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ")
      const get = (path: string) => fetch(`${base}/api/auth/${path}`, { headers: { cookie } })

      expect((await post("checkout", cookie)).status).toBe(500)
      expect((await get("customer/subscriptions/list?reference_id=secret-reference")).status).toBe(500)

      const { rows } = await pg.query<{ overlay_token: string }>(`select "overlay_token" from "profile"`)
      const line = await fetch(`${base}/api/overlay/${rows[0]!.overlay_token}/line`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ en: "This is a secret subtitle." }),
      })
      expect(line.status).toBe(502)

      // A sign-in that comes back from elsewhere with a state or an error nobody here knows.
      for (const query of ["code=x&state=secret-state", "error=secret-error"]) {
        expect((await fetch(`${base}/api/auth/callback/google?${query}`, { redirect: "manual" })).status).toBe(302)
      }

      const stranger = await fetch(`${base}/api/auth/sign-out`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: "https://stranger.test:8443" },
        body: "{}",
      })
      expect(stranger.status).toBe(403)
      const social = await fetch(`${base}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ provider: "secret-provider" }),
      })
      expect(social.ok).toBe(false)

      // Better Auth logs a refused address. A very long one must not keep the server busy.
      const started = Date.now()
      const long = await fetch(`${base}/api/auth/sign-out`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ callbackURL: `https://elsewhere.test/secret-path?by=${email}&token=secret-query&more=${"a".repeat(150_000)}` }),
      })
      expect(long.status).toBe(403)
      expect(Date.now() - started).toBeLessThan(3_000)

      // Sign-in reads the user, then the account by the user's id. Better Auth logs the second query itself.
      await pg.exec(`alter table "account" rename column "password" to "password_gone"`)
      expect((await post("sign-in/email")).ok).toBe(false)
      await pg.exec(`alter table "account" rename column "password_gone" to "password"`)
      // Postgres quotes a value of the wrong type in the error's message.
      await pg.exec(`alter table "session" alter column "ip_address" type integer using 0`)
      expect((await post("sign-in/email")).ok).toBe(false)
      await pg.exec(`alter table "session" alter column "ip_address" type text`)
      // It answers a refused row with the whole row in the error's detail.
      await pg.exec(`alter table "session" add constraint "refuse_all" check (false) not valid`)
      expect((await post("sign-in/email")).ok).toBe(false)
      // The session is still found, then its user isn't.
      await pg.exec(`alter table "user" rename column "email" to "email_gone"`)
      expect((await get("get-session")).ok).toBe(false)
      expect((await post("sign-in/email")).ok).toBe(false)
      await pg.exec(`alter table "session" rename column "token" to "token_gone"`)
      expect((await get("get-session")).ok).toBe(false)

      // This one is logged by the app itself, not by Better Auth.
      await pg.exec(`alter table "profile" rename column "overlay_token" to "overlay_token_gone"`)
      expect((await fetch(`${base}/api/overlay/secret-overlay-link`)).status).toBe(503)

      // What failed and where is still there: the SQL with placeholders, the reason and the call stack.
      await until("the log", () => /from "profile"[^\n]* = \$1/.test(output()))
      const log = output()
      expect(log).toMatch(/Polar checkout creation failed[^\n]*422[^\n]*value_error[^\n]*customer_email/)
      expect(log).toMatch(/subscriptions list with reference_id failed[^\n]*422[^\n]*value_error/)
      expect(log).toMatch(/translate failed[^\n]*422[^\n]*value_error/)
      expect(log).toMatch(/Failed to parse state/)
      expect(log).toMatch(/State not found/)
      expect(log).toMatch(/Provider not found/)
      expect(log).toMatch(/Invalid callbackURL: https:\/\/elsewhere\.test\n/)
      expect(log).toMatch(/Invalid origin: https:\/\/stranger\.test:8443\n/)
      expect(log).toMatch(/from "account"[^\n]* = \$1/)
      expect(log).toMatch(/fallback join for model account/)
      expect(log).toMatch(/fallback join for model user/)
      expect(log).toContain("22P02")
      expect(log).toMatch(/insert into "session"[^\n]*\$1/)
      expect(log).toContain("refuse_all")
      expect(log).toMatch(/from "session"[^\n]* = \$1/)
      expect(log).toMatch(/from "user"[^\n]* = \$1/)
      expect(log).toMatch(/\[api\] request failed[^\n]*Failed query: select "user_id"[^\n]* from "profile" where [^\n]* = \$1/)
      expect(log).toMatch(/\n\s+at /)
      const values = [email, PASSWORD, "Log Values", token, user.id, "10.1.2.3", "secret-reference", "secret-state", "secret-error", "secret-query", "secret-path", "secret-provider", "secret subtitle", "secret-overlay-link", "params:", "Failing row", "a".repeat(100)]
      for (const value of values) expect(log).not.toContain(value)
    }, {
      args: ["--import", `data:text/javascript,${encodeURIComponent(REFUSING)}`],
      env: { POLAR_ACCESS_TOKEN: "e2e", POLAR_PRODUCT: "e2e", AI_BASE_URL: "https://ai.test/v1" },
    }),
  )
})

test("an error keeps its call stack when its values are taken out", () => {
  // Node's error for a refused connection has no message of its own.
  const refused = Object.assign(new AggregateError([]), { code: "ECONNREFUSED", query: "select $1", parameters: ["secret-value"] })
  const stack = refused.stack
  withoutValues(withoutValues(refused))
  expect(refused.stack).toBe(stack)
  expect(refused).not.toHaveProperty("parameters")

  const failed = Object.assign(new Error("Failed query: select $1\nparams: secret-value"), { query: "select $1", params: ["secret-value"] })
  withoutValues(failed)
  const once = failed.stack
  expect(once).toContain("Error: Failed query: select $1\n    at ")
  expect(once).not.toContain("secret-value")
  withoutValues(failed)
  expect(failed.stack).toBe(once)
})

test("bad input and unreadable JSON lose what they quote", () => {
  // The Postgres driver cuts the stack's first line where the message has a line break.
  const bad = Object.assign(new Error('invalid input syntax for type integer: "secret\nline"'), { severity: "ERROR", code: "22P02", stack: 'PostgresError: invalid input syntax for type integer: "secret\n    at query (db.js:1:2)' })
  bad.name = "PostgresError"
  withoutValues(bad)
  expect(bad.stack).toBe('PostgresError: invalid input syntax for type integer: "…"\n    at query (db.js:1:2)')

  const german = Object.assign(new Error("ungültige Eingabesyntax für Typ integer: „secret“"), { severity: "FEHLER", code: "22P02" })
  withoutValues(german)
  expect(german.message).toBe('ungültige Eingabesyntax für Typ integer: "…"')

  let unreadable: unknown
  try {
    JSON.parse('{"a": secret}')
  } catch (error) {
    unreadable = withoutValues(error)
  }
  expect((unreadable as Error).message).toBe('Unexpected token "…" is not valid JSON')
})

test("a transaction that can't be saved fails without its values", async () => {
  cleanQueryErrors()
  const refused = Object.assign(new Error('violates foreign key constraint "a_b"'), { severity: "ERROR", code: "23503", detail: "Key (email)=(secret) is not present" })
  const session = new PostgresJsSession({ begin: () => Promise.reject(refused) } as never, {} as never, undefined)
  const error = await session.transaction(async () => {}).catch((e: unknown) => e)
  expect(error).toBe(refused)
  expect("detail" in refused).toBe(false)
})

test("an error answer keeps its kind but not what it repeats", () => {
  const answer = { error: "secret", detail: [{ type: "value_error", loc: ["body", "messages", 1], msg: "bad: secret line", input: "secret line" }] }
  expect(reasonIn(JSON.stringify(answer))).toBe('{"error":"…","detail":[{"type":"value_error","loc":["body","messages",1],"msg":"…","input":"…"}]}')
  expect(reasonIn("<p>secret line</p>")).toBe("…")
  const polar = Object.assign(new Error("Polar API returned a server error: 502 - secret line"), { statusCode: 502 })
  withoutValues(withoutValues(polar))
  expect(polar.message).toBe('Polar API returned a server error: 502 - …')
})

test("Better Auth's log lines keep names and hosts, not values", () => {
  const lines: unknown[][] = []
  const log = (...parts: unknown[]) => authLogger.log("error", ...parts)
  const print = console.error
  console.error = (...line) => lines.push(line)
  try {
    for (const address of ["http://localhost:3000", "https://a.test/secret", "//a.test/secret", 'https://a.test/x" secret', "secret"]) log(`Invalid origin: ${address}`)
    log("No mail to a@secret.test (see https://better-auth.com/docs/email)", "secret")
    const error = Object.assign(new Error("odd") as Error & Record<string, unknown>, { code: "odd_error", input: "secret", bytes: Buffer.alloc(100_000) })
    error.self = error
    // Everything points at everything, like a request and its socket.
    const parts: Record<string, unknown>[] = Array.from({ length: 40 }, () => ({}))
    for (const part of parts) parts.forEach((other, i) => (part[`part${i}`] = other))
    error.parts = parts
    log(error)
  } finally {
    console.error = print
  }
  const label = "ERROR [Better Auth]:"
  expect(lines.slice(0, 6)).toEqual([
    [`${label} Invalid origin: http://localhost:3000`],
    [`${label} Invalid origin: https://a.test`],
    [`${label} Invalid origin: …`],
    [`${label} Invalid origin: https://a.test`],
    [`${label} Invalid origin: …`],
    [`${label} No mail to …@… (see https://better-auth.com/docs/email)`, "…"],
  ])
  const printed = lines[6]![1] as Error & Record<string, unknown>
  expect([printed.message, printed.code, printed.input, printed.bytes, printed.self]).toEqual(["odd", "odd_error", "…", "…", "…"])
})

/** Runs `check` with the Claude keys pointed at a local server. `reply` gets the key and how often it was used. */
async function withClaude(
  keys: { primary?: string; key: string },
  reply: (key: string, call: number) => { status: number; retryAfter?: number },
  check: (used: string[]) => Promise<void>,
) {
  const used: string[] = []
  const server = createServer((req, res) => {
    const key = (req.headers.authorization ?? "").replace("Bearer ", "") || String(req.headers["x-api-key"])
    used.push(key)
    req.resume()
    const { status, retryAfter } = reply(key, used.filter((k) => k === key).length)
    res.writeHead(status, { "content-type": "application/json", ...(retryAfter ? { "retry-after": String(retryAfter) } : {}) })
    res.end(
      JSON.stringify(
        status === 200
          ? { id: "msg", type: "message", role: "assistant", model: "mock", content: [{ type: "text", text: "Tamam" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
          : { type: "error", error: { type: "error", message: "not now" } },
      ),
    )
  })
  const env = { ANTHROPIC_BASE_URL: `http://127.0.0.1:${await listen(server)}`, ANTHROPIC_API_KEY_PRIMARY: keys.primary ?? "", ANTHROPIC_API_KEY: keys.key }
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]))
  const shared = globalThis as { __claudeRouter?: unknown }
  Object.assign(process.env, env)
  delete shared.__claudeRouter
  try {
    await check(used)
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    delete shared.__claudeRouter
    server.close()
  }
}

const ask = () => claudeRouter()!.create({ model: "mock", max_tokens: 10, messages: [{ role: "user", content: "Okay" }] })

test("the second Claude key answers at once when the first is rate limited", async () => {
  await withClaude({ primary: "first", key: "second" }, (key) => (key === "first" ? { status: 429, retryAfter: 30 } : { status: 200 }), async (used) => {
    const started = Date.now()
    expect((await ask()).content[0]).toMatchObject({ text: "Tamam" })
    expect(used).toEqual(["first", "second"])
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})

test("a proxy error on the first Claude key also moves to the second", async () => {
  await withClaude({ primary: "first", key: "second" }, (key) => ({ status: key === "first" ? 522 : 200 }), async (used) => {
    await ask()
    expect(used).toEqual(["first", "second"])
  })
})

test("a single Claude key waits out a short rate limit, but not a long one", async () => {
  await withClaude({ key: "only" }, (_key, call) => (call === 1 ? { status: 429, retryAfter: 1 } : { status: 200 }), async (used) => {
    expect((await ask()).content[0]).toMatchObject({ text: "Tamam" })
    expect(used).toHaveLength(2)
  })
  await withClaude({ key: "only" }, (_key, call) => (call === 1 ? { status: 429, retryAfter: 30 } : { status: 200 }), async (used) => {
    expect(await ask().then(() => "answered", () => "failed")).toBe("failed")
    expect(used).toHaveLength(1)
    // The next line works again, so the key no longer counts as resting.
    await ask()
    expect(claudeRouter()!.status()[0]).toMatchObject({ ready: true })
  })
})
