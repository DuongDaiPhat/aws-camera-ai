import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiFetch, ApiError, setAccessToken } from './api-client';
import {
  deleteKnownFace,
  listKnownFaces,
  registerKnownFace,
  selectionDetails,
} from './known-faces-client';

afterEach(() => {
  vi.unstubAllGlobals();
  setAccessToken(null);
});
describe('US-09 API client', () => {
  it('để browser đặt multipart boundary và giữ token', async () => {
    const mocked = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', mocked);
    setAccessToken('test');
    const body = new FormData();
    body.append('personName', 'Test');
    await apiFetch('/known-faces', { method: 'POST', body });
    const headers = new Headers(mocked.mock.calls[0]?.[1]?.headers);
    expect(headers.has('Content-Type')).toBe(false);
    expect(headers.get('Authorization')).toBe('Bearer test');
  });

  it('tải danh sách người quen và chuyển tiếp AbortSignal', async () => {
    const payload = { data: [{ id: 'face-1', personName: 'An' }] };
    const mocked = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(payload)));
    vi.stubGlobal('fetch', mocked);
    const controller = new AbortController();

    expect(await listKnownFaces(controller.signal)).toEqual(payload);
    expect(mocked).toHaveBeenCalledWith(
      expect.stringMatching(/\/known-faces$/),
      expect.objectContaining({ signal: controller.signal }),
    );
  });

  it('đăng ký người quen với FormData đã trim và tùy chọn relationship/linkedUserId', async () => {
    const created = { id: 'face-2', personName: 'Bình' };
    const mocked = vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(new Response(JSON.stringify(created))));
    vi.stubGlobal('fetch', mocked);
    const controller = new AbortController();
    const fileA = new File(['a'], 'a.jpg', { type: 'image/jpeg' });
    const fileB = new File(['b'], 'b.png', { type: 'image/png' });

    const res1 = await registerKnownFace(
      '  Bình  ',
      '  Con trai  ',
      [fileA, fileB],
      [0, null],
      controller.signal,
      'viewer-1',
    );
    expect(res1).toEqual(created);

    const call1Init = mocked.mock.calls[0]?.[1];
    expect(call1Init?.method).toBe('POST');
    expect(call1Init?.signal).toBe(controller.signal);
    const body1 = call1Init?.body as FormData;
    expect(body1.get('personName')).toBe('Bình');
    expect(body1.get('relationship')).toBe('Con trai');
    expect(body1.get('linkedUserId')).toBe('viewer-1');
    expect(body1.get('faceSelections')).toBe('[0,null]');
    expect(body1.getAll('images')).toHaveLength(2);

    await registerKnownFace('  Lan ', '   ', [fileA], [null]);
    const body2 = mocked.mock.calls[1]?.[1]?.body as FormData;
    expect(body2.get('personName')).toBe('Lan');
    expect(body2.has('relationship')).toBe(false);
    expect(body2.has('linkedUserId')).toBe(false);
  });

  it('giữ details cho nhiều ảnh và từ chối mọi payload sai định dạng', async () => {
    const details = {
      images: [
        {
          imageIndex: 0,
          code: 'MULTIPLE_FACES',
          faces: [{ faceIndex: 1, boundingBox: { x: 0, y: 0, width: 1, height: 1 } }],
        },
        {
          imageIndex: 1,
          faces: [{ faceIndex: 0, boundingBox: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 } }],
        },
      ],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              code: 'MULTIPLE_FACES',
              message: 'Chọn mặt',
              details: {
                images: [
                  details.images[0],
                  {
                    imageIndex: 1,
                    code: 123,
                    faces: [
                      {
                        faceIndex: 0,
                        boundingBox: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
                        extra: true,
                      },
                    ],
                  },
                ],
              },
            },
          }),
          { status: 422 },
        ),
      ),
    );
    try {
      await apiFetch('/known-faces');
    } catch (error) {
      expect(selectionDetails(error)).toEqual(details);
    }

    expect(selectionDetails(new Error('not api error'))).toBeNull();
    expect(selectionDetails(new ApiError(422, 'ERR', ''))).toBeNull();
    expect(selectionDetails(new ApiError(422, 'ERR', '', '', 'invalid'))).toBeNull();
    expect(selectionDetails(new ApiError(422, 'ERR', '', '', {}))).toBeNull();
    expect(selectionDetails(new ApiError(422, 'ERR', '', '', { images: 'bad' }))).toBeNull();
    expect(selectionDetails(new ApiError(422, 'ERR', '', '', { images: [null] }))).toBeNull();
    expect(
      selectionDetails(
        new ApiError(422, 'ERR', '', '', { images: [{ imageIndex: 0.5, faces: [] }] }),
      ),
    ).toBeNull();
    expect(
      selectionDetails(
        new ApiError(422, 'ERR', '', '', { images: [{ imageIndex: 0, faces: 'none' }] }),
      ),
    ).toBeNull();
    expect(
      selectionDetails(
        new ApiError(422, 'ERR', '', '', {
          images: [
            {
              imageIndex: 0,
              faces: [{ faceIndex: '0', boundingBox: { x: 0, y: 0, width: 1, height: 1 } }],
            },
          ],
        }),
      ),
    ).toBeNull();
    expect(
      selectionDetails(
        new ApiError(422, 'ERR', '', '', {
          images: [{ imageIndex: 0, faces: [{ faceIndex: 0 }] }],
        }),
      ),
    ).toBeNull();
    expect(
      selectionDetails(
        new ApiError(422, 'ERR', '', '', {
          images: [
            {
              imageIndex: 0,
              faces: [{ faceIndex: 0, boundingBox: { x: -0.01, y: 0, width: 1, height: 1 } }],
            },
          ],
        }),
      ),
    ).toBeNull();
    expect(
      selectionDetails(
        new ApiError(422, 'ERR', '', '', {
          images: [{ imageIndex: 0, faces: [{ faceIndex: 0, boundingBox: { x: 2 } }] }],
        }),
      ),
    ).toBeNull();
  });

  it('phân biệt xóa hoàn tất và pending', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(
          new Response('{"recognitionStatus":"SYNC_PENDING"}', { status: 202 }),
        ),
    );
    expect(await deleteKnownFace('one')).toBeUndefined();
    expect(await deleteKnownFace('two')).toEqual({ recognitionStatus: 'SYNC_PENDING' });
  });
});
