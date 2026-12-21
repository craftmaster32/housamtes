/**
 * send-push stopped booting when web-push 4.0.0 (ESM, no default export) came
 * out: its import had no version, so a redeploy picked up the new major and
 * every push from the app failed with a 503. Every function must pin web-push
 * to the version whose default export the code uses.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

const FUNCTIONS_DIR = join(__dirname, '..', '..', 'supabase', 'functions');

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return tsFiles(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

describe('Edge Function web-push import', () => {
  const importers = tsFiles(FUNCTIONS_DIR).filter((f) =>
    /from\s+['"]npm:web-push/.test(readFileSync(f, 'utf8'))
  );

  it('is used by send-push and the shared push helper', () => {
    expect(importers.some((f) => f.includes(join('send-push', 'index.ts')))).toBe(true);
    expect(importers.some((f) => f.includes(join('_shared', 'push.ts')))).toBe(true);
  });

  it.each(importers.map((f) => [f.slice(FUNCTIONS_DIR.length + 1), f]))(
    '%s pins web-push to 3.x',
    (_name, file) => {
      const specs = [
        ...readFileSync(file, 'utf8').matchAll(/from\s+['"](npm:web-push[^'"]*)['"]/g),
      ].map((m) => m[1]);
      specs.forEach((spec) => expect(spec).toMatch(/^npm:web-push@3\.\d+\.\d+$/));
    }
  );
});
