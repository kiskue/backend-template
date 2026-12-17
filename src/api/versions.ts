import type { Container } from '../app/container.js';
import type { ApiVersion } from '../platform/http/versions.js';
import { V1 } from './v1/index.js';

/** Every version that still works. A new one lists only what changed and reuses the rest of the old one. */
export const API_VERSIONS: readonly ApiVersion<Container>[] = [V1];
