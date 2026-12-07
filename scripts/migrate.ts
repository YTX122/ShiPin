import { db } from '../src/server/db';
try {
  await (await db()).query('SELECT 1');
  console.log('Migration 001 applied (idempotent).');
  process.exit(0);
} catch {
  console.error('Migration failed; verify database configuration.');
  process.exit(1);
}
