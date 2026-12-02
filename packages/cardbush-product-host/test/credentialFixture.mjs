import { randomBytes } from 'node:crypto';
import test from 'node:test';

export function installIsolatedProductCredentials() {
  if (process.platform === 'win32') return;
  const keys = ['CARDBUSH_CREDENTIAL_KEY', 'CARDBUSH_CREDENTIAL_KEY_FILE'];
  const original = keys.map(key => [key, process.env[key]]);
  delete process.env.CARDBUSH_CREDENTIAL_KEY_FILE;
  process.env.CARDBUSH_CREDENTIAL_KEY = randomBytes(32).toString('hex');
  return () => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export function useIsolatedProductCredentials() {
  test.before(t => {
    const restore = installIsolatedProductCredentials();
    if (restore) t.after(restore);
  });
}
