import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const protectedFile = path.join(root, 'prisma', 'protected-objects.txt');
const migrationsDir = path.join(root, 'prisma', 'migrations');

const protectedObjects = fs
  .readFileSync(protectedFile, 'utf8')
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith('#'));

const dirs = fs
  .readdirSync(migrationsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const violations = [];

for (const dir of dirs) {
  if (/^000[1-9]|^001[0-5]/.test(dir)) continue; // baseline + Phase 2-4 migrations
  const sqlPath = path.join(migrationsDir, dir, 'migration.sql');
  if (!fs.existsSync(sqlPath)) continue;
  const sql = fs.readFileSync(sqlPath, 'utf8');

  if (/NO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(sql) || /DISABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(sql)) {
    violations.push(`${dir}: attempts to disable or unforce RLS`);
  }

  for (const obj of protectedObjects) {
    const escaped = obj.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const dropRe = new RegExp(`DROP\\s+.*\\b${escaped}\\b`, 'i');
    if (dropRe.test(sql)) {
      violations.push(`${dir}: drops protected object "${obj}"`);
    }
  }
}

if (violations.length > 0) {
  console.error('Database drift guard violations detected:');
  for (const v of violations) console.error(' -', v);
  process.exit(1);
}

console.log(`DB drift guard OK (${dirs.length} migration(s) checked against ${protectedObjects.length} protected objects).`);

