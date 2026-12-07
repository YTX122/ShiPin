import { stat } from 'node:fs/promises';
import { config } from '../src/server/config';
import path from 'node:path';
try {
  const s = await stat(path.join(config.dataDir, 'worker-heartbeat'));
  process.exit(Date.now() - s.mtimeMs < 90000 ? 0 : 1);
} catch {
  process.exit(1);
}
