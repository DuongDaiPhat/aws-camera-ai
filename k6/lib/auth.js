import http from 'k6/http';

/**
 * Shared k6 Authentication & Environment Helper (Gate 5 — Performance Test).
 *
 * IMPORTANT:
 * - Always call `setupAuth(...)` or `authenticateOnce(...)` inside k6 `setup()`.
 * - NEVER call login inside the default VU iteration loop (unless explicitly
 *   benchmarking Argon2id login burst on Local `AUTH_PROVIDER=jwt`).
 * - Never hardcode credentials or tokens; pass via `K6_*` environment variables.
 */

export function getBaseUrl() {
  return (__ENV.BASE_URL || 'https://argusai-staging.duckdns.org/api/v1').replace(/\/$/, '');
}

export function getAiBaseUrl() {
  return (__ENV.AI_BASE_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
}

export function getMode() {
  return (__ENV.K6_MODE || __ENV.PERF_MODE || 'staging').toLowerCase();
}

export function authHeaders(token, extraHeaders = {}) {
  return Object.assign(
    {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
    extraHeaders,
  );
}

export function aiHeaders(extraHeaders = {}) {
  const token = __ENV.AI_INTERNAL_TOKEN || '';
  const headers = Object.assign({ Accept: 'application/json' }, extraHeaders);
  if (token) {
    headers['X-Internal-Token'] = token;
  }
  return headers;
}

export function checkHealth(baseUrl = getBaseUrl()) {
  const res = http.get(`${baseUrl}/health`, {
    tags: { endpoint: 'health', phase: 'setup' },
    timeout: '10s',
  });
  if (res.status !== 200) {
    throw new Error(`Health check failed (HTTP ${res.status}) at ${baseUrl}/health`);
  }
  let version = 'unknown';
  try {
    version = res.json('version') || 'unknown';
  } catch {
    // Non-JSON or missing version field
  }
  return { status: res.status, version };
}

export function getAuthConfig(baseUrl = getBaseUrl()) {
  const res = http.get(`${baseUrl}/auth/config`, {
    tags: { endpoint: 'auth_config', phase: 'setup' },
    timeout: '10s',
  });
  if (res.status !== 200) {
    throw new Error(`GET /auth/config failed (HTTP ${res.status}): ${res.body || 'empty body'}`);
  }
  return res.json();
}

function resolveRoleCredentials(role) {
  const normalized = String(role || 'caregiver').toLowerCase();
  if (normalized === 'admin') {
    return {
      email: __ENV.K6_ADMIN_EMAIL || __ENV.E2E_ADMIN_EMAIL || '',
      password: __ENV.K6_ADMIN_PASSWORD || __ENV.E2E_ADMIN_PASSWORD || '',
      token: __ENV.K6_ADMIN_TOKEN || '',
      envHint: 'K6_ADMIN_EMAIL / K6_ADMIN_PASSWORD (or K6_ADMIN_TOKEN)',
    };
  }
  if (normalized === 'viewer') {
    return {
      email: __ENV.K6_VIEWER_EMAIL || __ENV.E2E_VIEWER_EMAIL || '',
      password: __ENV.K6_VIEWER_PASSWORD || __ENV.E2E_VIEWER_PASSWORD || '',
      token: __ENV.K6_VIEWER_TOKEN || '',
      envHint: 'K6_VIEWER_EMAIL / K6_VIEWER_PASSWORD (or K6_VIEWER_TOKEN)',
    };
  }
  if (normalized === 'caregiver-b' || normalized === 'caregiver_b') {
    return {
      email: __ENV.K6_CAREGIVER_B_EMAIL || __ENV.E2E_CAREGIVER_B_EMAIL || '',
      password: __ENV.K6_CAREGIVER_B_PASSWORD || __ENV.E2E_CAREGIVER_B_PASSWORD || '',
      token: __ENV.K6_CAREGIVER_B_TOKEN || '',
      envHint: 'K6_CAREGIVER_B_EMAIL / K6_CAREGIVER_B_PASSWORD (or K6_CAREGIVER_B_TOKEN)',
    };
  }
  return {
    email:
      __ENV.K6_CAREGIVER_EMAIL ||
      __ENV.K6_CAREGIVER_A_EMAIL ||
      __ENV.E2E_CAREGIVER_A_EMAIL ||
      __ENV.PERF_EMAIL ||
      '',
    password:
      __ENV.K6_CAREGIVER_PASSWORD ||
      __ENV.K6_CAREGIVER_A_PASSWORD ||
      __ENV.E2E_CAREGIVER_A_PASSWORD ||
      __ENV.PERF_PASSWORD ||
      '',
    token: __ENV.K6_ACCESS_TOKEN || __ENV.PERF_ACCESS_TOKEN || '',
    envHint: 'K6_CAREGIVER_EMAIL / K6_CAREGIVER_PASSWORD (or K6_ACCESS_TOKEN)',
  };
}

/**
 * Authenticates ONCE in `setup()` against either:
 * - Cognito inline proxy (`POST /auth/cognito-token`) on Staging
 * - Local JWT (`POST /auth/login`) when `AUTH_PROVIDER=jwt`
 * - Or returns an already-supplied bearer token (`accessToken`).
 */
export function authenticateOnce({ baseUrl = getBaseUrl(), role = 'caregiver', authConfig } = {}) {
  const creds = resolveRoleCredentials(role);
  if (creds.token) {
    return creds.token;
  }
  if (!creds.email || !creds.password) {
    throw new Error(
      `Missing credentials for k6 role "${role}". Set ${creds.envHint} in your shell (never commit secrets).`,
    );
  }

  const cfg = authConfig || getAuthConfig(baseUrl);
  if (cfg.provider === 'cognito') {
    const clientId = cfg.cognito && cfg.cognito.clientId;
    if (!clientId) {
      throw new Error('GET /auth/config returned provider=cognito without cognito.clientId');
    }
    const res = http.post(
      `${baseUrl}/auth/cognito-token`,
      JSON.stringify({
        username: creds.email,
        password: creds.password,
        clientId,
      }),
      {
        headers: { 'Content-Type': 'application/json' },
        tags: { endpoint: 'auth_cognito_token', phase: 'setup' },
        timeout: '15s',
      },
    );
    if (res.status !== 200) {
      throw new Error(
        `POST /auth/cognito-token failed for "${role}" (HTTP ${res.status}): ${res.body || 'empty body'}`,
      );
    }
    const accessToken = res.json('access_token');
    if (!accessToken) {
      throw new Error(`POST /auth/cognito-token succeeded for "${role}" without access_token`);
    }
    return accessToken;
  }

  const loginRes = http.post(
    `${baseUrl}/auth/login`,
    JSON.stringify({ email: creds.email, password: creds.password }),
    {
      headers: { 'Content-Type': 'application/json' },
      tags: { endpoint: 'auth_login', phase: 'setup' },
      timeout: '15s',
    },
  );
  if (loginRes.status !== 200) {
    throw new Error(
      `POST /auth/login failed for "${role}" (HTTP ${loginRes.status}): ${loginRes.body || 'empty body'}`,
    );
  }
  const jwtToken = loginRes.json('accessToken');
  if (!jwtToken) {
    throw new Error(`POST /auth/login succeeded for "${role}" without accessToken`);
  }
  return jwtToken;
}

/**
 * Full `setup()` helper for k6 scripts.
 * Checks `/health`, authenticates each requested role once, and optionally probes a route.
 */
export function setupAuth({
  baseUrl = getBaseUrl(),
  roles = ['caregiver'],
  probePath = '/auth/me',
  probeRole = roles[0],
} = {}) {
  const health = checkHealth(baseUrl);
  const authConfig = getAuthConfig(baseUrl);
  const tokens = {};

  for (const role of roles) {
    tokens[role] = authenticateOnce({ baseUrl, role, authConfig });
  }

  if (probePath && probeRole && tokens[probeRole]) {
    const probeRes = http.get(`${baseUrl}${probePath}`, {
      headers: authHeaders(tokens[probeRole]),
      tags: { endpoint: 'setup_probe', phase: 'setup' },
      timeout: '10s',
    });
    if (probeRes.status !== 200) {
      throw new Error(
        `Setup probe GET ${probePath} as "${probeRole}" failed (HTTP ${probeRes.status}): ${probeRes.body || 'empty body'}`,
      );
    }
  }

  return {
    baseUrl,
    aiBaseUrl: getAiBaseUrl(),
    mode: getMode(),
    provider: authConfig.provider || 'unknown',
    releaseVersion: health.version,
    tokens,
  };
}
