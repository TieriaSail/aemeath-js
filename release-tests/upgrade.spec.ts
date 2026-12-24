import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

for (const version of ['2.14.0-beta.1', '2.15.0-beta.0']) {
  test('packed IndexedDB upgrade and rollback: ' + version, async ({ page, context }) => {
    const origin = 'https://upgrade.test';
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
      if (url.pathname === '/contract.mjs') return route.fulfill({
        contentType: 'application/javascript', body: readFileSync('release-tests/upgrade-contract.mjs'),
      });
      const match = /^\/(old|current)\/([\w-]+\.js)$/.exec(url.pathname);
      if (!match) return route.abort();
      const base = match[1] === 'old' ? join('upgrade', version) : 'package';
      const path = join('.release-candidate', base, 'dist', match[2]!);
      return route.fulfill({ contentType: 'application/javascript', body: readFileSync(path) });
    });
    // A fresh page per boot removes JS memory while retaining the real origin's storage.
    async function boot(entry: string, key: string, write: boolean) {
      await page.goto(origin + '/');
      await page.evaluate(async path => {
        const contract = '/contract.mjs';
        const { exerciseQueue } = await import(contract);
        const sdk = await import(path);
        Object.assign(window, { exercise: (key: string, write: boolean) =>
          exerciseQueue(sdk, key, 'indexeddb', write) });
      }, '/' + entry + '/singleton.js');
      try {
        if (write) await context.setOffline(true);
        await page.waitForFunction(offline => navigator.onLine === !offline, write);
        return await page.evaluate(({ key, write }) => Reflect.get(window, 'exercise')(key, write), { key, write });
      } finally { if (write) await context.setOffline(false); }
    }
    for (const [from, to] of [['old', 'current'], ['current', 'old']] as const) {
      const key = 'upgrade-' + from;
      const original = await boot(from, key, true);
      expect(original).toHaveLength(2);
      expect(await boot(to, key, false)).toEqual(original);
      expect(await boot(from, key, false)).toEqual([]);
    }
    expect(errors).toEqual([]);
  });
}
