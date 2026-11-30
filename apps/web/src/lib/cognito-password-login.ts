import { getAuthConfig } from './auth-config';
import { getCognitoManager } from './cognito-session';
import { setAccessToken } from './api-client';
import { markBrowserSession } from './auth-session';

export interface CognitoPasswordCredentials {
  email: string;
  password: string;
}

/**
 * Sign in to Cognito using the USER_PASSWORD_AUTH flow.
 *
 * Instead of redirecting to the Cognito Hosted UI, this function calls the
 * Cognito /oauth2/token endpoint directly with the user's credentials. The app
 * keeps its own branded login page (LoginForm) while Cognito still handles all
 * credential verification, MFA policy, and token issuance.
 *
 * The flow:
 *   1. POST credentials to the backend proxy at /auth/cognito-token, which
 *      forwards to Cognito InitiateAuth (USER_PASSWORD_AUTH) in a server-side
 *      context so the client_secret is never exposed to the browser.
 *   2. Receive the access_token and store it via the shared api-client helper.
 *   3. Store the full OIDC user object in sessionStorage so the existing
 *      getCognitoManager().getUser() check still works for silent renewal.
 */
export async function loginWithCognitoPassword(
  credentials: CognitoPasswordCredentials,
): Promise<void> {
  const config = await getAuthConfig();

  if (config.provider !== 'cognito' || !config.cognito) {
    throw new Error('Ứng dụng không dùng Cognito.');
  }

  const { authority, clientId, scope } = config.cognito;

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
      scope,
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

  const tokens = (await response.json()) as {
    access_token: string;
    id_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };

  // Persist the access token through the shared helper so all subsequent
  // apiFetch calls automatically include the Authorization header.
  setAccessToken(tokens.access_token);
  markBrowserSession();

  // Reconstruct a minimal OIDC user object and store it in sessionStorage so
  // getCognitoManager().getUser() can still find the session for silent renewal.
  if (tokens.refresh_token) {
    const manager = await getCognitoManager(config);
    const expiresAt = Math.floor(Date.now() / 1000) + (tokens.expires_in ?? 3600);

    // oidc-client-ts stores users under a fixed key; we write the same shape.
    const userKey = `oidc.user:${authority}:${clientId}`;
    const userRecord = {
      access_token: tokens.access_token,
      id_token: tokens.id_token ?? '',
      refresh_token: tokens.refresh_token,
      token_type: 'Bearer',
      scope,
      expires_at: expiresAt,
      profile: { sub: '', iss: authority, aud: clientId, exp: expiresAt, iat: expiresAt },
    };
    // manager exposes storeUser to sync state; fall back to raw sessionStorage write.
    if (
      typeof (manager as unknown as { storeUser?: (u: unknown) => Promise<void> }).storeUser ===
      'function'
    ) {
      await (manager as unknown as { storeUser: (u: unknown) => Promise<void> }).storeUser(
        userRecord,
      );
    } else {
      window.sessionStorage.setItem(userKey, JSON.stringify(userRecord));
    }
  }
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
