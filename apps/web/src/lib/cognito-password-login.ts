import type { AuthConfig } from './auth-config';
import { getAuthConfig } from './auth-config';
import { getCognitoManager } from './cognito-session';
import { setAccessToken } from './api-client';
import { markBrowserSession } from './auth-session';

export interface CognitoPasswordCredentials {
  email: string;
  password: string;
}

interface CognitoTokenResponse {
  access_token: string;
  id_token?: string;
  refresh_token?: string;
  expires_in?: number;
}

async function storeCognitoOidcUser(
  config: AuthConfig,
  tokens: CognitoTokenResponse,
): Promise<void> {
  if (!tokens.refresh_token || config.provider !== 'cognito' || !config.cognito) return;
  const { authority, clientId, scope } = config.cognito;
  const manager = await getCognitoManager(config);
  const { User } = await import('oidc-client-ts');
  const expiresAt = Math.floor(Date.now() / 1000) + (tokens.expires_in ?? 3600);

  const oidcUser = new User({
    access_token: tokens.access_token,
    id_token: tokens.id_token ?? '',
    refresh_token: tokens.refresh_token,
    token_type: 'Bearer',
    scope,
    expires_at: expiresAt,
    profile: { sub: '', iss: authority, aud: clientId, exp: expiresAt, iat: expiresAt },
  });

  if (
    typeof (manager as unknown as { storeUser?: (u: unknown) => Promise<void> }).storeUser ===
    'function'
  ) {
    await (manager as unknown as { storeUser: (u: unknown) => Promise<void> }).storeUser(oidcUser);
  } else {
    window.sessionStorage.setItem(`oidc.user:${authority}:${clientId}`, oidcUser.toStorageString());
  }
}

/**
 * Sign in to Cognito using the USER_PASSWORD_AUTH flow.
 *
 * Instead of redirecting to the Cognito Hosted UI, this function calls the
 * backend proxy at /auth/cognito-token, which forwards to Cognito InitiateAuth
 * (USER_PASSWORD_AUTH) so the app keeps its branded LoginForm.
 */
export async function loginWithCognitoPassword(
  credentials: CognitoPasswordCredentials,
): Promise<void> {
  const config = await getAuthConfig();

  if (config.provider !== 'cognito' || !config.cognito) {
    throw new Error('Ứng dụng không dùng Cognito.');
  }

  const { clientId } = config.cognito;

  // Exchange credentials for tokens via the backend proxy.
  // The proxy calls AWS Cognito InitiateAuth so the app client secret
  // (if any) stays server-side and never reaches the browser.
  const base = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3001/api/v1';
  const response = await fetch(`${base}/auth/cognito-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: credentials.email,
      password: credentials.password,
      clientId,
    }),
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { message?: string };
    const status = response.status;

    if (status === 401 || status === 400) {
      throw new CognitoLoginError('EMAIL_OR_PASSWORD_INCORRECT');
    }
    if (status === 423) {
      throw new CognitoLoginError('ACCOUNT_LOCKED');
    }
    throw new CognitoLoginError('UNKNOWN', body.message);
  }

  const tokens = (await response.json()) as CognitoTokenResponse;

  // Persist the access token through the shared helper so all subsequent
  // apiFetch calls automatically include the Authorization header.
  setAccessToken(tokens.access_token);
  markBrowserSession();

  // Store a real oidc-client-ts User instance so manager.storeUser() can
  // serialize it via toStorageString() without throwing.
  await storeCognitoOidcUser(config, tokens);
}

export type CognitoLoginErrorCode = 'EMAIL_OR_PASSWORD_INCORRECT' | 'ACCOUNT_LOCKED' | 'UNKNOWN';

export class CognitoLoginError extends Error {
  constructor(
    public readonly code: CognitoLoginErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'CognitoLoginError';
  }
}
