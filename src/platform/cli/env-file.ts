import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';

/** Ports used on a developer's PC, with the settings that repeat them in an address. */
const PORTS: Record<string, string[]> = {
  PORT: ['PUBLIC_URL'],
  DB_PORT: [],
  REDIS_PORT: ['REDIS_URL'],
  SMTP_PORT: [],
  MAIL_UI_PORT: [],
};

/**
 * Turns .env.example into a working .env: new random secrets, and the next free port wherever
 * another project on this PC already uses the usual one.
 */
export async function fillExample(
  example: string,
  appName: string,
  isFree: (port: number) => Promise<boolean> = portIsFree,
): Promise<string> {
  const randoms = new Map<string, string>();
  let text = example
    .replace(/<random:(\w+)>/g, (_match, name: string) => {
      const value = randoms.get(name) ?? randomBytes(24).toString('hex');
      randoms.set(name, value);
      return value;
    })
    .replaceAll('<key>', () => randomBytes(32).toString('base64'))
    .replace(/^APP_NAME=.*$/m, `APP_NAME=${appName}`);
  for (const [name, addresses] of Object.entries(PORTS)) {
    const usual = Number(new RegExp(`^${name}=(\\d+)$`, 'm').exec(text)?.[1]);
    if (!usual) continue;
    let port = usual;
    while (!(await isFree(port))) port += 1;
    if (port === usual) continue;
    text = text.replace(`\n${name}=${usual}\n`, `\n${name}=${port}\n`);
    for (const address of addresses) {
      text = text.replace(new RegExp(`^(${address}=.*):${usual}(.*)$`, 'm'), `$1:${port}$2`);
    }
  }
  return text;
}

/** `My Shop API` becomes `my-shop-api`. */
export const toAppName = (folder: string): string =>
  folder
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+|-+$/g, '')
    .slice(0, 41) || 'backend';

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' });
    const finish = (free: boolean) => {
      socket.destroy();
      resolve(free);
    };
    socket.once('connect', () => finish(false)).once('error', () => finish(true));
  });
}
