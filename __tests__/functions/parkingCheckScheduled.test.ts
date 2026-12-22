import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

// parking-check takes the spot for a reservation when its slot starts. It only
// runs if a cron job calls it, so a migration must schedule it.
const MIGRATIONS = join(__dirname, '../../supabase/migrations');

function scheduleMigration(): string {
  const file = readdirSync(MIGRATIONS).find((name) => {
    const sql = readFileSync(join(MIGRATIONS, name), 'utf8');
    return /cron\.schedule\(\s*'parking-check'/.test(sql);
  });
  if (!file) throw new Error('No migration schedules parking-check');
  return readFileSync(join(MIGRATIONS, file), 'utf8');
}

describe('parking-check schedule', () => {
  it('runs every 5 minutes', () => {
    expect(scheduleMigration()).toMatch(/'parking-check',\s*'\*\/5 \* \* \* \*'/);
  });

  it('calls the parking-check function', () => {
    expect(scheduleMigration()).toMatch(/\/functions\/v1\/parking-check'/);
  });

  it('is only created on the production database', () => {
    expect(scheduleMigration()).toMatch(/not the production database; parking-check not scheduled/);
  });

  it('replaces an older job of the same name instead of adding a second one', () => {
    expect(scheduleMigration()).toMatch(/cron\.unschedule\('parking-check'\)/);
  });
});
