import { readFileSync } from 'node:fs';

/** The commit this build came from. CI writes `release.json`; a local checkout has none. */
export function readReleaseCommit(path = 'release.json'): string {
  try {
    const release = JSON.parse(readFileSync(path, 'utf8')) as { commit?: unknown };
    return typeof release.commit === 'string' ? release.commit : 'unknown';
  } catch {
    return 'local';
  }
}
