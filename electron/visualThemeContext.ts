import fs from 'node:fs/promises';
import path from 'node:path';
import { visualThemeTokens, type VisualThemeContext } from './visualThemeContextSchema';

function normalizeVisualTheme(input: VisualThemeContext): VisualThemeContext {
  if (!input || !['bright', 'dark'].includes(input.theme)
    || !['light', 'dark', 'system', 'custom'].includes(input.preference)
    || !['light', 'dark'].includes(input.colorScheme)) throw new Error('Invalid visual theme context.');
  const value = (raw: unknown) => {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 512 || /[{}\u0000]/.test(raw)) throw new Error('Invalid visual theme value.');
    return raw.trim();
  };
  return {
    theme: input.theme, preference: input.preference, colorScheme: input.colorScheme,
    background: value(input.background), fontFamily: value(input.fontFamily),
    tokens: Object.fromEntries(visualThemeTokens.map(token => [token, value(input.tokens?.[token])])) as VisualThemeContext['tokens'],
  };
}

/** The Runtime observes presentation fields only. Publishing the same theme
 * again does not invalidate the model's existing environment observation. */
export async function readVisualThemeContext(filePath: string, signal?: AbortSignal): Promise<VisualThemeContext | null> {
  const text = await fs.readFile(filePath, { encoding: 'utf8', signal }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  if (!text) return null;
  const snapshot = JSON.parse(text) as VisualThemeContext & { version?: number };
  if (snapshot?.version !== 1) throw new Error('Invalid visual theme snapshot version.');
  return normalizeVisualTheme(snapshot);
}

/** A small, atomic, read-only-to-the-agent snapshot; no settings or secrets. */
export class VisualThemeContextStore {
  private pending: Promise<void> = Promise.resolve();
  constructor(private readonly filePath: string) {}

  write(input: VisualThemeContext): Promise<void> {
    const context = {
      version: 1, updatedAt: new Date().toISOString(),
      ...normalizeVisualTheme(input),
    };
    const serialized = JSON.stringify(context, null, 2) + '\n';
    const task = this.pending.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.writeFile(this.filePath + '.tmp', serialized, 'utf8');
      await fs.rename(this.filePath + '.tmp', this.filePath);
    });
    this.pending = task;
    return task;
  }
}
