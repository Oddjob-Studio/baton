import type { Run } from "./core/types.ts";

/**
 * One message to your phone through ntfy. It passes through someone else's
 * server, so it says only which task; the rest is behind the link.
 */
export async function notify(topicUrl: string, message: { title: string; body: string; link: string; urgent?: boolean }): Promise<boolean> {
  if (!topicUrl) return false;
  try {
    const url = new URL(topicUrl);
    const res = await fetch(url.origin, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        topic: url.pathname.slice(1), title: message.title, message: message.body, click: message.link,
        priority: message.urgent ? 4 : 3,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.error(`[notify] ntfy answered ${res.status}`);
    return res.ok;
  } catch (err) {
    // The run is saved either way. This only means nobody was told.
    console.error("[notify]", (err as Error).message);
    return false;
  }
}

export const runMessage = (run: Run, publicUrl: string) => ({
  title: { needs_me: "Baton needs you", done: "Baton finished", failed: "Baton could not finish" }[run.state as "done"],
  body: `Task #${run.taskId}`,
  link: `${publicUrl}/r/${run.id}`,
  urgent: run.state === "needs_me",
});
