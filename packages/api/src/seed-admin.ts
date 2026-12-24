/**
 * Create the first admin.
 *
 *   npm run seed:admin -- owner@primemarketpay.com "Your Name"
 *
 * The password is generated rather than chosen, and printed once.
 * A seeded account with a password someone picked in a hurry is
 * the account that still has "Admin123!" on it a year later.
 *
 * Only ever creates an `owner`, and only when no admin exists.
 * After the first one, admins are created from inside the console
 * by someone already authenticated, so account creation is
 * always attributable.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { neon } from '@neondatabase/serverless';
import { AdminRepo } from '@primemarketpay/db';
import { hashPassword } from '@primemarketpay/identity';

function loadEnv(): void {
  const path = resolve(process.cwd(), '.env');
  if (!existsSync(path)) return;
  try {
    (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(path);
  } catch {
    /* the errors below are clearer than a parse failure */
  }
}

/** Readable but high entropy: 4 groups of 5 base32 chars, ~90 bits. */
function generatePassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const pick = () =>
    Array.from(randomBytes(5))
      .map((b) => alphabet[b % alphabet.length])
      .join('');
  return [pick(), pick(), pick(), pick()].join('-');
}

export async function seedAdmin(): Promise<void> {
  loadEnv();

  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set.');
    process.exit(1);
  }

  const email = process.argv[3];
  const name = process.argv[4] ?? 'Owner';

  if (!email || !email.includes('@')) {
    console.error('Usage: npm run seed:admin -- you@example.com "Your Name"');
    process.exit(1);
  }

  const sql = neon(url);
  const admin = new AdminRepo(sql);

  const existing = (await sql`SELECT count(*)::int AS n FROM admin_users`) as unknown as Array<{ n: number }>;
  if (existing[0].n > 0) {
    console.error(
      'An admin already exists. Create further admins from inside the console,\n' +
        'so every account is attributable to whoever created it.',
    );
    process.exit(1);
  }

  const password = generatePassword();
  const id = await admin.createAdmin({
    email,
    name,
    passwordHash: await hashPassword(password),
    role: 'owner',
  });

  console.log('\nOwner admin created.\n');
  console.log(`  Email     ${email}`);
  console.log(`  Password  ${password}`);
  console.log(`  Role      owner`);
  console.log(`  Id        ${id}`);
  console.log('\nShown once. Only a scrypt hash is stored.');
  console.log('Sign in at http://localhost:3002/admin/login\n');
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href;

if (isMain) {
  seedAdmin().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
