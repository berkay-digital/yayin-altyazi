import { createFileRoute } from "@tanstack/react-router"
import { dbStartFailed } from "@/server/db"

/**
 * For the container health check: the process answers. It stays 200 while the database or Claude is away,
 * because a restart would not bring them back. Only a start that failed for good (a broken migration, a wrong password)
 * counts as down. `/api/health` is the one that checks the dependencies.
 */
export const Route = createFileRoute("/api/up")({
  server: {
    handlers: {
      GET: () => {
        const ok = !dbStartFailed()
        return Response.json({ ok }, { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } })
      },
    },
  },
})
