import { DatabaseNotReady, dbReady } from "./db"
import { logFailure } from "./log"

/**
 * An answer for "not now". Plain text on purpose: an overlay page can stay open across updates, and pages from
 * before this helper take any JSON that isn't a 404 for their config, then cover the stream with an error page.
 * A body that doesn't parse makes them keep the config they have.
 */
export const plain = (status: number, text: string, retryAfter: number) =>
  new Response(text, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "retry-after": String(retryAfter) },
  })

/** Runs an API handler once the database is ready. A failure becomes a plain 503, never a framework error in JSON. */
export async function withDb(handle: () => Promise<Response>): Promise<Response> {
  try {
    await dbReady()
    return await handle()
  } catch (error) {
    // While the database starts, the start itself logs what is going on.
    if (!(error instanceof DatabaseNotReady)) logFailure("[api] request failed", error)
    return plain(503, "unavailable", 5)
  }
}
