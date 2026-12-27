import { createFileRoute } from "@tanstack/react-router"
import { handleBeat } from "@/server/overlay"
import { allow, tooMany } from "@/server/rate-limit"
import { withDb } from "@/server/respond"

export const Route = createFileRoute("/api/overlay/$token/beat")({
  server: {
    handlers: {
      POST: async ({ params }) => {
        if (!allow(`beat:${params.token}`, 6, 60_000)) return tooMany()
        return withDb(async () => {
          const r = await handleBeat(params.token)
          return Response.json(r.body, { status: r.status })
        })
      },
    },
  },
})
