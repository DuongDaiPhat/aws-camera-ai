import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_BASE_URL,
  ApiError,
  apiFetch,
  apiFetchBlob,
  apiUpload,
  getAccessToken,
  refreshSessionToken,
  setAccessToken,
  subscribeAccessTokenChange,
} from './api-client';
import { getAuthConfig } from './auth-config';
import { refreshCognitoToken } from './cognito-session';

vi.mock('./auth-config', () => ({ getAuthConfig: vi.fn(async () => ({ provider: 'jwt' })) }));
vi.mock('./cognito-session', () => ({ refreshCognitoToken: vi.fn() }));

afterEach(() => {
  setAccessToken(null);
  vi.unstubAllGlobals();
  vi.mocked(getAuthConfig).mockResolvedValue({ provider: 'jwt' });
  vi.mocked(refreshCognitoToken).mockReset();
});

describe('ApiError', () => {
  it('giu lai status, code va traceId de hien thi cho nguoi dung', () => {
    const error = new ApiError(401, 'TOKEN_EXPIRED', 'Token het han', 'trace-123');

    expect(error).toBeInstanceOf(Error);
    expect(error.status).toBe(401);
    expect(error.code).toBe('TOKEN_EXPIRED');
    expect(error.traceId).toBe('trace-123');
  });
});

describe('apiFetch', () => {
  it('refresh Cognito không gọi endpoint refresh local', async () => {
    vi.mocked(getAuthConfig).mockResolvedValue({
      provider: 'cognito',
      cognito: {
        authority: 'https://issuer.invalid/pool',
        clientId: 'client',
        domain: 'https://login.invalid',
        scope: 'openid email profile',
      },
    });
    vi.mocked(refreshCognitoToken).mockResolvedValue('new-cognito-access');
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(apiFetch('/auth/me')).resolves.toEqual({ ok: true });
    expect(refreshCognitoToken).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer new-cognito-access',
    });
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/auth/refresh'))).toBe(false);
  });

  it('tự refresh đúng một lần khi access token hết hạn rồi gọi lại API', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: 'TOKEN_EXPIRED', message: 'Token hết hạn' } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ accessToken: 'new-access', refreshToken: '', expiresIn: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    setAccessToken('expired-access');

    await expect(apiFetch<{ status: string }>('/events')).resolves.toEqual({ status: 'ok' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]?.[0]).toContain('/auth/refresh');
    expect(fetchMock.mock.calls[2]?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer new-access',
    });
  });

  it('không lặp refresh khi lần gọi lại vẫn nhận 401', async () => {
    const unauthorized = new Response(
      JSON.stringify({ error: { code: 'TOKEN_EXPIRED', message: 'Token hết hạn' } }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    );
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(unauthorized)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ accessToken: 'new-access', refreshToken: '', expiresIn: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: 'TOKEN_EXPIRED', message: 'Token hết hạn' } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(apiFetch('/events')).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('không gọi refresh khi chính yêu cầu đăng nhập trả 401', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: 'INVALID_CREDENTIALS', message: 'Sai mật khẩu' } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      apiFetch('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: 'admin@camerai.local', password: 'wrong-password' }),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('shares one local refresh across concurrent 401 responses and retries with the new token', async () => {
    let resolveRefresh!: (response: Response) => void;
    let started!: () => void;
    const refreshing = new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });
    const refreshStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/auth/refresh')) {
        started();
        return refreshing;
      }
      const authorization = new Headers(init?.headers).get('Authorization');
      return authorization === 'Bearer renewed-access'
        ? Response.json({ path: new URL(String(url)).pathname })
        : Response.json({}, { status: 401 });
    });
    vi.stubGlobal('fetch', fetchMock);
    setAccessToken('expired-access');
    const me = apiFetch('/auth/me');
    const accounts = apiFetch('/users?page=1');
    await refreshStarted;
    resolveRefresh(Response.json({ accessToken: 'renewed-access' }));
    await expect(Promise.all([me, accounts])).resolves.toEqual([
      { path: expect.stringMatching(/\/auth\/me$/) },
      { path: expect.stringMatching(/\/users$/) },
    ]);
    const refreshCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).endsWith('/auth/refresh'),
    );
    expect(refreshCalls).toHaveLength(1);
    expect(refreshCalls[0][1]).toMatchObject({ method: 'POST', credentials: 'include' });
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(getAccessToken()).toBe('renewed-access');
  });

  it('clears browser auth and sends the user to login when the local refresh token is revoked', async () => {
    const assign = vi.fn();
    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      location: { pathname: '/admin', assign },
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    });
    const document = { cookie: 'camerai_session=active' };
    vi.stubGlobal('document', document);
    setAccessToken('expired-access');
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: 'TOKEN_REVOKED', message: 'Refresh revoked' } },
          { status: 401 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    await expect(apiFetch('/auth/me')).rejects.toMatchObject({
      status: 401,
      code: 'TOKEN_REVOKED',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getAccessToken()).toBeNull();
    expect(storage.size).toBe(0);
    expect(document.cookie).toBe('camerai_session=; Path=/; Max-Age=0; SameSite=Lax');
    expect(assign).toHaveBeenCalledWith('/login');
  });

  it('preserves the current token on a failed voluntary refresh and publishes changes only once', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ accessToken: 'new-access' }));
    vi.stubGlobal('fetch', fetchMock);
    setAccessToken('current-access');
    const changed = vi.fn();
    const unsubscribe = subscribeAccessTokenChange(changed);
    try {
      await expect(refreshSessionToken()).resolves.toBe('current-access');
      expect(changed).not.toHaveBeenCalled();
      await expect(refreshSessionToken()).resolves.toBe('new-access');
      setAccessToken('new-access');
      expect(changed.mock.calls).toEqual([['new-access']]);
    } finally {
      unsubscribe();
    }
    setAccessToken(null);
    expect(changed).toHaveBeenCalledTimes(1);
  });
});

describe('apiUpload', () => {
  it('gui multipart bang XMLHttpRequest va bao cao tien do upload', async () => {
    const progressValues: number[] = [];

    class MockXMLHttpRequest {
      status = 200;
      responseText = JSON.stringify({ cameraId: 'camera-1', sourceType: 'VIDEO_FILE' });
      statusText = 'OK';
      withCredentials = false;
      upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      headers: Record<string, string> = {};

      open(_method: string, _url: string): void {}

      setRequestHeader(name: string, value: string): void {
        this.headers[name] = value;
      }

      send(_body: FormData): void {
        this.upload.onprogress?.({
          lengthComputable: true,
          loaded: 50,
          total: 100,
        } as ProgressEvent);
        this.onload?.();
      }
    }

    vi.stubGlobal('XMLHttpRequest', MockXMLHttpRequest);
    setAccessToken('access-token');

    const result = await apiUpload<{ cameraId: string; sourceType: string }>(
      '/cameras/camera-1/source/video',
      new FormData(),
      (progress) => progressValues.push(progress),
    );

    expect(result.sourceType).toBe('VIDEO_FILE');
    expect(progressValues).toEqual([50]);
  });
});

describe('API response and request options', () => {
  it('returns an empty result for JSON 204 and a Blob for a binary response', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        new Response('binary fixture', { headers: { 'Content-Type': 'application/octet-stream' } }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(apiFetch('/account/profile', { method: 'PATCH' })).resolves.toBeUndefined();
    const blob = await apiFetchBlob('/documents/unit-fixture');
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('application/octet-stream');
    await expect(blob.text()).resolves.toBe('binary fixture');
  });

  it.each([
    ['non-JSON', '<html>Bad gateway</html>', 'Bad gateway'],
    ['legacy message', '{"message":"Invalid value"}', 'Invalid value'],
    [
      'validation array',
      '{"message":["Name required","Invalid phone"]}',
      'Name required; Invalid phone',
    ],
  ])('reports %s errors with the expected fallback message', async (_, body, message) => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(body, { status: 502, statusText: 'Bad gateway' })),
    );

    await expect(apiFetch('/account')).rejects.toMatchObject({
      name: 'ApiError',
      status: 502,
      code: 'UNKNOWN',
      message,
    });
  });

  it('preserves a server error’s code, trace, details and message', async () => {
    const error = {
      code: 'INVALID_PHONE',
      message: 'Invalid phone number',
      traceId: 'trace-1',
      details: { field: 'phone' },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error }, { status: 422 })),
    );

    await expect(apiFetch('/account/profile', { method: 'PATCH' })).rejects.toMatchObject(error);
  });

  it('forwards explicit authorization, content type and abort signal', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    setAccessToken('stored-access');
    const { signal } = new AbortController();

    await apiFetch('/account/profile', {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer explicit-access',
        'Content-Type': 'application/merge-patch+json',
      },
      body: '{}',
      signal,
    });

    expect(fetchMock).toHaveBeenCalledWith(`${API_BASE_URL}/account/profile`, {
      method: 'PATCH',
      credentials: 'include',
      headers: {
        Authorization: 'Bearer explicit-access',
        'content-type': 'application/merge-patch+json',
      },
      body: '{}',
      signal,
    });
  });

  it('omits the caller’s multipart content type so fetch can add the boundary', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const body = new FormData();
    body.append('value', 'fixture');

    await apiFetch('/documents/unit-fixture', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data', 'X-Request-Id': 'id-1' },
      body,
    });

    expect(fetchMock).toHaveBeenCalledWith(`${API_BASE_URL}/documents/unit-fixture`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'x-request-id': 'id-1' },
      body,
    });
  });

  it('does not restart the refresh flow after a direct refresh request receives 401', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}, { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(apiFetch('/auth/refresh', { method: 'POST' })).rejects.toMatchObject({
      status: 401,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('loads an existing browser token when the module has no in-memory token', () => {
    const getItem = vi.fn(() => 'restored-access');
    vi.stubGlobal('window', { sessionStorage: { getItem, removeItem: vi.fn() } });

    expect(getAccessToken()).toBe('restored-access');
    expect(getAccessToken()).toBe('restored-access');
    expect(getItem).toHaveBeenCalledOnce();
    expect(getItem).toHaveBeenCalledWith('camerai_access_token');
  });
});

function mockUploadRequests() {
  const requests: TestUploadRequest[] = [];
  class TestUploadRequest {
    open = vi.fn();
    setRequestHeader = vi.fn();
    send = vi.fn();
    status = 0;
    statusText = '';
    responseText = '';
    withCredentials = false;
    upload = {
      onprogress: null as
        ((event: Pick<ProgressEvent, 'lengthComputable' | 'loaded' | 'total'>) => void) | null,
    };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor() {
      requests.push(this);
    }

    respond(status: number, responseText: string, statusText = '') {
      this.status = status;
      this.responseText = responseText;
      this.statusText = statusText;
      this.onload?.();
    }
  }
  vi.stubGlobal('XMLHttpRequest', TestUploadRequest);
  return requests;
}

describe('API multipart transport', () => {
  const path = '/documents/unit-fixture';

  it('sends the original form with credentials, omits authorization with no token, and ignores unknown totals', async () => {
    const [form, progress, requests] = [new FormData(), vi.fn(), mockUploadRequests()] as const;
    const upload = apiUpload(path, form, progress);
    const [request] = requests;

    expect(request.open).toHaveBeenCalledWith('POST', `${API_BASE_URL}${path}`);
    expect(request.withCredentials).toBe(true);
    expect(request.setRequestHeader).not.toHaveBeenCalled();
    expect(request.send).toHaveBeenCalledOnce();
    expect(request.send).toHaveBeenCalledWith(form);
    request.upload.onprogress?.({ lengthComputable: false, loaded: 2, total: 0 });
    request.upload.onprogress?.({ lengthComputable: true, loaded: 2, total: 3 });
    request.respond(201, '{"id":"upload-1"}');

    await expect(upload).resolves.toEqual({ id: 'upload-1' });
    expect(progress.mock.calls).toEqual([[67]]);
  });

  it.each([
    ['empty', 204, ''],
    ['malformed JSON', 200, 'unexpected payload'],
  ] as const)(
    'returns an empty result for a successful %s body without a progress callback',
    async (_, status, body) => {
      const requests = mockUploadRequests();
      const upload = apiUpload(path, new FormData());
      const [request] = requests;
      request.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 });
      request.respond(status, body);

      await expect(upload).resolves.toEqual({});
    },
  );

  it('reports network failures without attempting a token refresh', async () => {
    const requests = mockUploadRequests();
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const upload = apiUpload(path, new FormData());
    requests[0].onerror?.();

    await expect(upload).rejects.toMatchObject({
      name: 'ApiError',
      status: 0,
      code: 'NETWORK_ERROR',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      'structured 403',
      403,
      '{"error":{"code":"FORBIDDEN","message":"Denied","traceId":"trace-1"}}',
      'Forbidden',
      { code: 'FORBIDDEN', message: 'Denied', traceId: 'trace-1' },
    ],
    ['malformed 502', 502, 'bad JSON', 'Bad gateway', { code: 'UNKNOWN', message: 'Bad gateway' }],
    [
      'unexpected 1xx status',
      199,
      '',
      'Unexpected status',
      { code: 'UNKNOWN', message: 'Unexpected status' },
    ],
  ] as const)('reports a %s without refreshing', async (_, status, body, statusText, expected) => {
    const requests = mockUploadRequests();
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const upload = apiUpload(path, new FormData());
    requests[0].respond(status, body, statusText);

    await expect(upload).rejects.toMatchObject({ name: 'ApiError', status, ...expected });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refreshes on 401 and resends the same form with the renewed token and callback', async () => {
    const requests = mockUploadRequests();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ accessToken: 'renewed-access' }));
    vi.stubGlobal('fetch', fetchMock);
    setAccessToken('expired-access');
    const form = new FormData();
    const progress = vi.fn();
    const upload = apiUpload(path, form, progress);
    expect(requests[0].setRequestHeader).toHaveBeenCalledWith(
      'Authorization',
      'Bearer expired-access',
    );
    requests[0].respond(401, '{}');

    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1].send).toHaveBeenCalledWith(form);
    expect(requests[1].setRequestHeader).toHaveBeenCalledWith(
      'Authorization',
      'Bearer renewed-access',
    );
    requests[1].upload.onprogress?.({ lengthComputable: true, loaded: 3, total: 3 });
    requests[1].respond(201, '{"id":"upload-2"}');

    await expect(upload).resolves.toEqual({ id: 'upload-2' });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      `${API_BASE_URL}/auth/refresh`,
      expect.objectContaining({ method: 'POST' }),
    );
    expect(progress).toHaveBeenCalledWith(100);
  });

  it('ends the retry after another XHR 401 and clears the rejected token', async () => {
    const requests = mockUploadRequests();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ accessToken: 'renewed-access' }));
    vi.stubGlobal('fetch', fetchMock);
    setAccessToken('expired-access');
    const upload = apiUpload(path, new FormData());
    requests[0].respond(401, '{}');

    await vi.waitFor(() => expect(requests).toHaveLength(2));
    requests[1].respond(401, '{"error":{"code":"TOKEN_REJECTED"}}', 'Unauthorized');

    await expect(upload).rejects.toMatchObject({ status: 401, code: 'TOKEN_REJECTED' });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(2);
    expect(getAccessToken()).toBeNull();
  });

  it('clears the expired token when refresh fails on the login page without navigating again', async () => {
    const requests = mockUploadRequests();
    const failure = new Error('Refresh offline');
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(failure);
    const assign = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', { location: { pathname: '/login', assign } });
    setAccessToken('expired-access');
    const upload = apiUpload(path, new FormData());
    requests[0].respond(401, '{}');

    await expect(upload).rejects.toBe(failure);
    expect(requests).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(getAccessToken()).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });
});
