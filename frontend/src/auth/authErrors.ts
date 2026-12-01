import { ApiError } from '../api/client';
import { authText as t } from '../i18n/zh-CN/auth';

export function authErrorMessage(error: unknown, changingPassword = false) {
  if (!(error instanceof ApiError)) return t.requestError;
  if (error.code === 'unauthorized') return changingPassword ? t.expired : t.invalidCredentials;
  if (error.code !== 'invalid_state') return t.requestError;

  switch (error.details?.reason) {
    case 'invite_required': return t.inviteRequired;
    case 'invalid_upgrade_code': return t.invalidUpgradeCode;
    case 'registration_closed': return t.registrationClosed;
  }
  switch (error.status) {
    case 401: return changingPassword ? t.invalidCurrentPassword : t.invalidCredentials;
    case 403: return t.originError;
    case 409: return t.unavailable;
    case 422: return changingPassword ? t.passwordHint : t.invalidInput;
    case 429: return t.tooManyAttempts;
    default: return t.requestError;
  }
}
