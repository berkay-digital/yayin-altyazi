import { spawn } from "node:child_process"
import { createServer, type Server } from "node:http"
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from "node:net"
import { PGlite } from "@electric-sql/pglite"
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm"
import { expect } from "e2e"
import { claudeRouter } from "../src/server/claude.ts"
import { test } from "./support/fixtures.ts"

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
async function withApp(databaseUrl: string, check: (base: string) => Promise<void>) {
  const probe = createTcpServer()
  const port = await listen(probe)
  await new Promise((resolve) => probe.close(resolve))
  const base = `http://127.0.0.1:${port}`
  const server = spawn(process.execPath, [".output/server/index.mjs"], {
    stdio: "ignore",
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
    },
  })
  try {
    await until("the app", () => fetch(`${base}/api/up`).then((r) => r.ok, () => false))
    await check(base)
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

test("a database that goes silent doesn't hold requests, and the app recovers by itself", async () => {
  test.setTimeout(90_000)
  // The embedded database behind a socket. Silent means that connections stay open but get no answer.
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
  const dbPort = await listen(server)
  try {
    // All connections share one session here, so named prepared statements would clash.
    await withApp(`postgres://postgres:postgres@127.0.0.1:${dbPort}/postgres?prepare=false`, async (base) => {
      const healthy = () => fetch(`${base}/api/health`).then((r) => r.ok)
      await until("the database", healthy)
      expect((await fetch(`${base}/api/overlay/some-token`)).status).toBe(404)

      silent = true
      const started = Date.now()
      await expectNoDatabase(base)
      expect(Date.now() - started).toBeLessThan(12_000)

      silent = false
      await until("the database to be back", healthy)
      expect((await fetch(`${base}/api/overlay/some-token`)).status).toBe(404)
    })
  } finally {
    for (const socket of sockets) socket.destroy()
    server.close()
    await pg.close()
  }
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
