import type { DataSource } from 'typeorm';
import type { AppConfig } from '../../platform/config/config.js';
import type { Outbox } from '../../platform/jobs/outbox.js';
import type { Fetch } from '../../platform/http-client.js';
import type { Logger } from '../../platform/logging/logger.js';
import type { Realtime } from '../../platform/realtime/realtime.js';
import type { RateLimiter } from '../../platform/security/rate-limiter.js';
import type { AuditService } from '../audit/audit.service.js';
import type { AlertService } from '../notifications/alert.service.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import { RolesService } from '../roles/roles.service.js';
import { AccountService } from './account.service.js';
import { JwtAuthenticator } from './authenticator.js';
import { SessionCookies } from './cookies.js';
import { KeyStore } from './keys.js';
import { OneTimeLinks } from './links.js';
import { LoginAttempts } from './login-attempts.js';
import { LoginService } from './login.service.js';
import { MfaService } from './mfa.service.js';
import { PasswordConfirmation } from './password-confirmation.js';
import { PasswordRules } from './password-rules.js';
import { SessionsService } from './sessions.service.js';
import { TokenService } from './tokens.js';

export interface AuthServices {
  auth: JwtAuthenticator;
  keys: KeyStore;
  cookies: SessionCookies;
  sessions: SessionsService;
  links: OneTimeLinks;
  passwords: PasswordConfirmation;
  mfa: MfaService;
  login: LoginService;
  accounts: AccountService;
  roles: RolesService;
}

/** Builds everything for signing in, in the order in which the parts need each other. */
export function createAuth(basics: {
  config: AppConfig;
  logger: Logger;
  db: DataSource;
  outbox: Outbox;
  limiter: RateLimiter;
  audit: AuditService;
  alerts: AlertService;
  notifications: NotificationsService;
  realtime: Realtime;
  fetch?: Fetch | undefined;
}): AuthServices {
  const { config, logger, db, limiter, alerts, realtime } = basics;
  const keys = new KeyStore(config.auth.keysDir);
  const tokens = new TokenService(config, keys);
  const cookies = new SessionCookies(config, tokens);
  const sessions = new SessionsService({
    ...basics,
    tokens,
    onEnded: (sessionIds) => realtime.endSessions(sessionIds),
    onReuse: (details) => void alerts.raise('session.reused-token', 'A login token was used twice', details),
  });
  const links = new OneTimeLinks(db);
  const attempts = new LoginAttempts(limiter);
  const passwords = new PasswordConfirmation(basics);
  const rules = new PasswordRules({
    minLength: config.auth.passwordMinLength,
    leakCheck: config.auth.passwordLeakCheck,
    logger,
    fetch: basics.fetch,
  });
  const roles = new RolesService(db);
  const mfa = new MfaService({ ...basics, sessions, passwords });
  const login = new LoginService({ ...basics, attempts, sessions, mfa });
  const accounts = new AccountService({
    ...basics,
    attempts,
    links,
    rules,
    passwords,
    login,
    mfa,
    sessions,
    roles,
  });
  const auth = new JwtAuthenticator({ ...basics, keys, tokens, cookies, sessions });
  return { auth, keys, cookies, sessions, links, passwords, mfa, login, accounts, roles };
}
