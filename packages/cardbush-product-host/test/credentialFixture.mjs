import { randomBytes } from 'node:crypto';
import test from 'node:test';

export function useIsolatedProductCredentials() {
  if (process.platform === 'win32') return;
  const keys = ['CARDBUSH_CREDENTIAL_KEY', 'CARDBUSH_CREDENTIAL_KEY_FILE'];
  test.before(t => {
    const original = keys.map(key => [key, process.env[key]]);
    t.after(() => {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    delete process.env.CARDBUSH_CREDENTIAL_KEY_FILE;
    process.env.CARDBUSH_CREDENTIAL_KEY = randomBytes(32).toString('hex');
  });
}
