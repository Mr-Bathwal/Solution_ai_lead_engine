/**
 * Readiness, for a load balancer or an uptime check: /healthz says the process answers; /readyz says
 * it can also reach MongoDB, so it can serve a page. The ping has a short deadline, so a database that
 * hangs makes the check fail fast instead of piling up requests.
 */
export async function databaseReady(db, { timeoutMs = 2000 } = {}) {
  let timer;
  try {
    await Promise.race([
      db.command({ ping: 1 }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), timeoutMs); }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
