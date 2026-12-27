import { createFileRoute } from "@tanstack/react-router"
import { auth } from "@/server/auth"
import { withDb } from "@/server/respond"

const handle = ({ request }: { request: Request }) => withDb(() => auth.handler(request))

export const Route = createFileRoute("/api/auth/$")({
  server: { handlers: { GET: handle, POST: handle } },
})
