import { describe, expect, it } from 'vitest';
import { securitySettings, testsByControl } from '../../../src/modules/audit/evidence.js';
import { testConfig } from '../../support/config.js';

describe('evidence for an auditor', () => {
  it('sorts the tests by the controls in their names', () => {
    const assertionResults = [
      { fullName: 'keys work [ISO 8.24]', status: 'passed' },
      { fullName: 'login is refused [ISO 8.5, 8.24] after five tries', status: 'failed' },
      { fullName: 'files [ISO 8.10] are deleted [ISO 8.10] [ISO 8.24]', status: 'passed' },
      { fullName: 'nothing special', status: 'passed' },
    ];
    const { text, failed, controls } = testsByControl({ testResults: [{ assertionResults }] });
    expect({ failed, controls }).toEqual({ failed: 1, controls: 3 });
    expect(text).toContain('4 tests ran, and 1 of them failed');
    expect(text.slice(text.indexOf('##'))).toBe(
      [
        '## 8.5\n\n- **failed** login is refused after five tries',
        '## 8.10\n\n- files are deleted',
        '## 8.24\n\n- keys work\n- **failed** login is refused after five tries\n- files are deleted\n',
      ].join('\n\n'),
    );
  });

  it('shows the settings without any secret', () => {
    const config = testConfig({ DB_PASSWORD: 'db-secret', MFA_REQUIRED: 'all' });
    const text = securitySettings(config);
    expect(text).toContain('| Two-step sign-in | all |');
    for (const secret of ['db-secret', config.secrets.app, config.db.host]) expect(text).not.toContain(secret);
  });

  it('says whether pushes leave through another company', () => {
    const expo = { PUSH_PROVIDER: 'expo', EXPO_ACCESS_TOKEN: 'expo-secret' };
    expect(securitySettings(testConfig())).toContain('| Pushes to phones | off |');
    expect(securitySettings(testConfig(expo))).toContain('| Pushes to phones | through Expo, without personal data |');
    expect(securitySettings(testConfig(expo))).not.toContain('expo-secret');
  });
});
