/**
 * Wait for a public projection document that is written asynchronously.
 * A 404 is the expected not-yet-published state; permission, server, and
 * network errors remain failures and are never retried as if the document
 * were merely late.
 */
export const PUBLIC_PROJECTION_WAIT_BUDGET_MS = 60_000;

export async function waitForPublicProjectionResponse(
  read: () => Promise<Response>,
  timeoutMs: number
): Promise<Response> {
  const startedAt = Date.now();
  let reads = 0;

  while (true) {
    const response = await read();
    reads += 1;

    if (response.status === 404) {
      const remainingMs = timeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        throw new Error(
          `La proyección pública no apareció en ${timeoutMs} ms (${reads} lecturas; último HTTP 404).`
        );
      }
      // A 404 is expected while the background write is pending. Keep the
      // emulator poll modest so diagnostics do not become their own load.
      await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, remainingMs)));
      continue;
    }

    if (!response.ok) {
      throw new Error(`La consulta de la proyección pública respondió HTTP ${response.status}.`);
    }

    return response;
  }
}
