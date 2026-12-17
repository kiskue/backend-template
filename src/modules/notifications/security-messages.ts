import { defineNotification, type NotificationKind } from './define.js';
import type { EmailData, MfaChange } from './templates.js';

/** An account can be in danger, so the person also gets an email with the same name. See `notifications.warn()`. */
export type SecurityName = 'password-changed' | 'new-device' | 'mfa-changed' | 'wrong-codes' | 'wrong-passwords';
export type SecurityData<Name extends SecurityName> = Omit<EmailData[Name], 'when'>;

const category = 'security';
const NOT_YOU = 'If this was not you, reset your password now and tell us.';
const HINDI_IKAW = 'Kung hindi ikaw ito, i-reset ngayon ang password mo at ipaalam sa amin.';

const NABAGO: Record<MfaChange, string> = {
  'turned on': 'Na-on ang two-step sign-in ng account mo.',
  'turned off': 'Na-off ang two-step sign-in ng account mo.',
  'turned off by an admin': 'In-off ng isang admin ang two-step sign-in ng account mo.',
  'given new recovery codes': 'May mga bagong recovery code ang account mo.',
  'used with a recovery code': 'May gumamit ng recovery code ng account mo.',
};

export const SECURITY: { [Name in SecurityName]: NotificationKind<SecurityData<Name>> } = {
  'password-changed': defineNotification({
    category,
    screen: 'inbox',
    en: {
      title: 'Your password was changed',
      push: 'If this was not you, reset it now.',
      inbox: `Your password was changed. All other devices were signed out. ${NOT_YOU}`,
    },
    fil: {
      title: 'Napalitan ang password mo',
      push: 'Kung hindi ikaw ito, i-reset ito ngayon.',
      inbox: `Napalitan ang password mo. Na-sign out ang lahat ng iba pang device. ${HINDI_IKAW}`,
    },
  }),

  'new-device': defineNotification<SecurityData<'new-device'>>({
    category,
    screen: 'devices',
    en: {
      title: 'New sign-in',
      push: 'Someone signed in to your account. Tap to see your devices.',
      inbox: ({ device }) =>
        `Someone signed in to your account with ${device}. If this was not you, sign that device out and choose a new password.`,
    },
    fil: {
      title: 'Bagong pag-sign in',
      push: 'May nag-sign in sa account mo. I-tap para makita ang mga device mo.',
      inbox: ({ device }) =>
        `May nag-sign in sa account mo gamit ang ${device}. Kung hindi ikaw ito, i-sign out ang device na iyon at pumili ng bagong password.`,
    },
  }),

  'mfa-changed': defineNotification<SecurityData<'mfa-changed'>>({
    category,
    screen: 'inbox',
    en: {
      title: 'Two-step sign-in changed',
      push: 'If this was not you, reset your password now.',
      inbox: ({ change }) => `Two-step sign-in was ${change} for your account. ${NOT_YOU}`,
    },
    fil: {
      title: 'Nabago ang two-step sign-in',
      push: 'Kung hindi ikaw ito, i-reset ngayon ang password mo.',
      inbox: ({ change }) => `${NABAGO[change]} ${HINDI_IKAW}`,
    },
  }),

  'wrong-codes': defineNotification({
    category,
    screen: 'inbox',
    en: {
      title: 'Someone may know your password',
      push: 'Someone entered your password, and then wrong codes.',
      inbox:
        'Someone entered your correct password, and then several wrong codes. They did not get in. If this was not you, choose a new password now.',
    },
    fil: {
      title: 'Maaaring may nakakaalam ng password mo',
      push: 'May naglagay ng password mo, at pagkatapos ay mga maling code.',
      inbox:
        'May naglagay ng tamang password mo, at pagkatapos ay ilang maling code. Hindi sila nakapasok. Kung hindi ikaw ito, pumili ngayon ng bagong password.',
    },
  }),

  'wrong-passwords': defineNotification({
    category,
    screen: 'devices',
    en: {
      title: 'Someone may be using your account',
      push: 'A device entered several wrong passwords. Tap to see your devices.',
      inbox:
        'A device that is signed in to your account entered several wrong passwords. If this was not you, reset your password now. That signs out every device.',
    },
    fil: {
      title: 'Maaaring may ibang gumagamit ng account mo',
      push: 'May device na naglagay ng ilang maling password. I-tap para makita ang mga device mo.',
      inbox:
        'May naka-sign in na device sa account mo na naglagay ng ilang maling password. Kung hindi ikaw ito, i-reset ngayon ang password mo. Masa-sign out nito ang lahat ng device.',
    },
  }),
};
