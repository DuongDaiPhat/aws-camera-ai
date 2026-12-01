'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, setAccessToken } from '@/lib/api-client';
import { login } from '@/lib/auth-client';
import { markLoginEntrance } from '@/lib/login-entrance';
import { getAuthConfig, type AuthConfig } from '@/lib/auth-config';
import { CognitoLoginError, loginWithCognitoPassword } from '@/lib/cognito-password-login';
import { clearBrowserSession } from '@/lib/auth-session';
import styles from './login.module.css';

export function LoginForm() {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [isPasswordVisible, setPasswordVisible] = useState(false);
  const [isSubmitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);

  useEffect(() => {
    let active = true;
    // A new sign-in must not reuse the previous provider's browser token.
    setAccessToken(null);
    clearBrowserSession();
    getAuthConfig()
      .then((config) => {
        if (active) setAuthConfig(config);
      })
      .catch(() => {
        if (active) setErrorMessage('Không tải được cấu hình đăng nhập. Hãy tải lại trang.');
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const credentials = {
      email: String(fields.get('email') ?? '').trim(),
      password: String(fields.get('password') ?? ''),
    };
    setEmail(credentials.email);
    setPassword(credentials.password);
    setSubmitting(true);
    setErrorMessage(null);

    try {
      if (authConfig?.provider === 'cognito') {
        // Inline password flow: keeps the branded login page, Cognito still
        // handles credential verification and token issuance server-side.
        // No redirect to Cognito Hosted UI (FR-UX: consistent branding).
        await loginWithCognitoPassword(credentials);
      } else {
        await login(credentials);
      }
      markLoginEntrance();
      // Full browser navigation ensures middleware and RSC see the new session cookie
      // immediately instead of hitting Next.js client router's stale redirect cache.
      window.location.replace('/');
    } catch (error: unknown) {
      setErrorMessage(toLoginErrorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  if (!authConfig) {
    return (
      <p className={styles.authStatus} role={errorMessage ? 'alert' : 'status'}>
        {errorMessage ?? 'Đang tải…'}
      </p>
    );
  }

  return (
    <form className={styles.form} onSubmit={handleSubmit} method="post" noValidate>
      <div className={styles.field}>
        <label htmlFor="email">Email</label>
        <input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          placeholder="ten@domain.com"
          aria-invalid={errorMessage ? true : undefined}
          aria-describedby={errorMessage ? 'login-error' : undefined}
          required
          autoFocus
        />
      </div>

      <div className={styles.field}>
        <label htmlFor="password">Mật khẩu</label>
        <div className={styles.passwordField}>
          <input
            id="password"
            name="password"
            type={isPasswordVisible ? 'text' : 'password'}
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="Tối thiểu 8 ký tự"
            aria-invalid={errorMessage ? true : undefined}
            aria-describedby={errorMessage ? 'login-error' : undefined}
            required
          />
          <button
            className={styles.visibilityButton}
            type="button"
            onClick={() => setPasswordVisible((current) => !current)}
            aria-label={isPasswordVisible ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
          >
            {isPasswordVisible ? 'Ẩn' : 'Hiện'}
          </button>
        </div>
      </div>

      {errorMessage ? (
        <div id="login-error" className={styles.error} role="alert">
          <span aria-hidden="true">!</span>
          <p>{errorMessage}</p>
        </div>
      ) : null}

      <button className={styles.submitButton} type="submit" disabled={!ready || isSubmitting}>
        {isSubmitting ? 'Đang đăng nhập…' : 'Đăng nhập'}
      </button>

      <p className={styles.securityNote}>Sai mật khẩu 5 lần liên tiếp sẽ khóa tài khoản 15 phút.</p>
    </form>
  );
}

function toLoginErrorMessage(error: unknown): string {
  if (error instanceof CognitoLoginError) {
    if (error.code === 'EMAIL_OR_PASSWORD_INCORRECT') {
      return 'Email hoặc mật khẩu không đúng. Hãy kiểm tra và thử lại.';
    }
    if (error.code === 'ACCOUNT_LOCKED') {
      return 'Tài khoản tạm khóa trong 15 phút vì đăng nhập sai nhiều lần.';
    }
    return 'Không kết nối được hệ thống. Hãy thử lại sau ít phút.';
  }
  if (error instanceof ApiError && error.status === 423) {
    return 'Tài khoản tạm khóa trong 15 phút vì đăng nhập sai nhiều lần.';
  }
  if (error instanceof ApiError && error.status === 400) {
    return 'Thông tin chưa hợp lệ. Mật khẩu cần ít nhất 8 ký tự.';
  }
  if (error instanceof ApiError && error.status === 401) {
    return 'Email hoặc mật khẩu không đúng. Hãy kiểm tra và thử lại.';
  }
  return 'Không kết nối được hệ thống. Hãy thử lại sau ít phút.';
}
