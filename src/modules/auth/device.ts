const BROWSERS: [RegExp, string][] = [
  [/\bEdg(?:e|A|iOS)?\//, 'Edge'],
  [/\bOPR\//, 'Opera'],
  [/\bSamsungBrowser\//, 'Samsung Internet'],
  [/\bFirefox\/|\bFxiOS\//, 'Firefox'],
  [/\bChrome\/|\bCriOS\//, 'Chrome'],
  [/\bSafari\//, 'Safari'],
];
const SYSTEMS: [RegExp, string][] = [
  [/\bAndroid\b/, 'Android'],
  [/\biPhone\b|\biPad\b|\biOS\b/, 'iOS'],
  [/\bWindows\b/, 'Windows'],
  [/\bMac OS X\b|\bMacintosh\b/, 'macOS'],
  [/\bLinux\b/, 'Linux'],
];

/**
 * A name people recognise, such as "Chrome on Windows" or "shop-app 2.1.0 on Android". It is shown in
 * emails, so nothing the caller sends is copied into it except a plain app name and version.
 */
export function deviceName(userAgent = '', client = ''): string {
  const find = (list: [RegExp, string][]) => list.find(([pattern]) => pattern.test(userAgent))?.[1];
  const app = /^([a-z][\w-]{0,30})\/(\d[\w.-]{0,15})$/i.exec(client);
  const name = app ? `${app[1]} ${app[2]}` : find(BROWSERS);
  const system = find(SYSTEMS);
  if (name && system) return `${name} on ${system}`;
  return name ?? system ?? 'an unknown device';
}
