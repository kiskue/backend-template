import { mkdirSync, writeFileSync } from 'node:fs';
import { format, resolveConfig } from 'prettier';
import { API_VERSIONS } from '../src/api/versions.js';
import { buildOpenApi } from '../src/platform/http/openapi.js';

/** Writes one file per API version. CI compares them with the main branch to catch breaking changes. */
mkdirSync('openapi', { recursive: true });
for (const version of API_VERSIONS) {
  const path = `openapi/${version.name}.json`;
  const text = JSON.stringify(buildOpenApi(version, 'API'));
  writeFileSync(path, await format(text, { ...(await resolveConfig(path)), filepath: path }));
  console.log(`Wrote ${path}`);
}
