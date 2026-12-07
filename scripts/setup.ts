import { db, id, now, audit } from '../src/server/db';
import { passwordHash } from '../src/server/auth';
const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD;
if (!email || !/^\S+@\S+\.\S+$/.test(email) || !password || password.length < 12) {
  console.error(
    'Set ADMIN_EMAIL and ADMIN_PASSWORD (12+ characters) in the server environment first.',
  );
  process.exit(1);
}
try {
  const d = await db();
  await d.transaction(async (tx) => {
    await tx.query("SELECT key FROM settings WHERE key='generation_paused' FOR UPDATE");
    const rows = await tx.query("SELECT id FROM users WHERE role='admin'");
    if (rows.length) throw new Error('Administrator already exists');
    await tx.query(
      'INSERT INTO users(id,email,name,password_hash,role,created_at) VALUES($1,$2,$3,$4,$5,$6)',
      [id(), email, '管理员', await passwordHash(password), 'admin', now()],
    );
  });
  await audit(null, 'admin.cli_bootstrap');
  console.log('Administrator initialized. Remove ADMIN_PASSWORD from the environment after setup.');
  process.exit(0);
} catch {
  console.error(
    'Setup refused or failed; verify existing administrator and database configuration.',
  );
  process.exit(1);
}
