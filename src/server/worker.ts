import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from './config';
import { Worker } from 'bullmq';
import { connection, dispatch, jobQueue } from './queue';
import { processTask } from './tasks';
import { initStorage } from './storage';
async function main() {
  if (config.mode !== 'production') throw new Error('Local mode uses the web process');
  await initStorage();
  const workers: Worker[] = [];
  for (const kind of ['generation', 'export'] as const) {
    const concurrency =
      kind === 'generation' ? config.generationConcurrency : config.exportConcurrency;
    await jobQueue(kind).setGlobalConcurrency(concurrency);
    const w = new Worker('zomio-' + kind, (job) => processTask(job.data.taskId), {
      connection: connection(),
      concurrency,
      lockDuration: 90000,
    });
    w.on('failed', () => console.error('Worker job interrupted; inspect task status in admin'));
    workers.push(w);
  }
  const timer = setInterval(() => {
    void dispatch().catch(() => console.error('Task dispatch unavailable'));
  }, 5000);
  await dispatch();
  const heartbeat = setInterval(() => {
    void writeFile(path.join(config.dataDir, 'worker-heartbeat'), new Date().toISOString()).catch(
      () => {},
    );
  }, 15000);
  await writeFile(path.join(config.dataDir, 'worker-heartbeat'), new Date().toISOString());
  const close = async () => {
    clearInterval(timer);
    clearInterval(heartbeat);
    await Promise.all(workers.map((w) => w.close()));
    process.exit(0);
  };
  process.on('SIGTERM', close);
  process.on('SIGINT', close);
  console.log('Zomio production workers ready');
}
main().catch(() => {
  console.error('Worker startup failed; verify database, Redis and storage configuration');
  process.exitCode = 1;
});
