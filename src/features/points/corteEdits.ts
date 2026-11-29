/** The reason a cut edit was refused, as the dialog shows it: the error's own
 * message (the callable explains itself in Spanish; a network error keeps its
 * text), except for an opaque internal failure or no message at all. */
export function corteRefusal(error: unknown, fallback: string): string {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (code === "functions/internal" || typeof message !== "string" || !message.trim()) return fallback;
  return message;
}
