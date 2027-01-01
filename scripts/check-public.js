import { setTimeout as delay } from 'node:timers/promises';

export async function checkHealth(url, { attempts = 5, pause = 12000, requestTimeout = 25000 } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let detail;
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: AbortSignal.timeout(requestTimeout),
      });
      if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
        const result = await response.json();
        if (result?.status === 'ok') {
          console.log(`Pulse health OK (attempt ${attempt}/${attempts})`);
          return;
        }
        detail = 'JSON status is not ok';
      } else {
        detail = response.ok ? 'expected JSON, received another response type' : `HTTP ${response.status}`;
        await response.body?.cancel();
      }
    } catch (error) {
      detail = error.name === 'TimeoutError' ? 'request timed out' : 'no valid HTTP response';
    }
    console.warn(`Pulse health attempt ${attempt}/${attempts}: ${detail}`);
    if (attempt < attempts) await delay(pause);
  }
  throw new Error('Pulse is still unavailable after all health checks.');
}

if (process.env.PULSE_RUN_PUBLIC_CHECK === '1') {
  try {
    await checkHealth('https://pulse-chat-tota.onrender.com/api/health');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
