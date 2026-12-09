// @vitest-environment jsdom
import { act, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getHousehold, type Household } from '@/lib/household-client';
import { useHousehold } from './useHousehold';

vi.mock('@/lib/household-client', () => ({ getHousehold: vi.fn() }));

const household: Household = {
  ownerId: 'owner-1',
  members: [],
  cameras: [],
  contacts: [],
  settings: { retentionDays: 7, storageQuotaGb: 10 },
  storage: { alertMediaBytes: '0' },
  authProvider: 'jwt',
};
const updated: Household = { ...household, settings: { ...household.settings, retentionDays: 14 } };
const getSnapshot = vi.mocked(getHousehold);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let root: Root;
let state: ReturnType<typeof useHousehold>;

function Harness() {
  state = useHousehold();
  return null;
}

async function render(view: ReactNode = <Harness />) {
  await act(async () => root.render(view));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  getSnapshot.mockReset().mockResolvedValue(household);
  root = createRoot(document.createElement('div'));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('useHousehold', () => {
  it('tải snapshot ban đầu và hủy signal khi unmount', async () => {
    const request = deferred<Household>();
    getSnapshot.mockReturnValueOnce(request.promise);

    await render();
    const signal = getSnapshot.mock.calls[0][0];
    expect(signal?.aborted).toBe(false);
    expect(state).toMatchObject({ data: null, loading: true, busy: false, error: '', notice: '' });

    await act(async () => request.resolve(household));
    expect(state).toMatchObject({ data: household, loading: false, error: '' });

    await render(null);
    expect(signal?.aborted).toBe(true);
  });

  it.each([
    [new Error('Household permission denied'), 'Household permission denied'],
    ['offline', 'Không tải được hộ gia đình.'],
  ])(
    'tắt trạng thái loading ban đầu và báo lỗi khi tải snapshot thất bại (%s)',
    async (reason, message) => {
      getSnapshot.mockRejectedValueOnce(reason);

      await render();

      expect(state).toMatchObject({ data: null, loading: false, error: message, notice: '' });
    },
  );

  it.each(['resolved', 'rejected'] as const)(
    'cô lập request đang hoạt động khỏi kết quả đã bị hủy (%s sau đó)',
    async (outcome) => {
      const oldRequest = deferred<Household>();
      const newRequest = deferred<Household>();
      getSnapshot.mockReturnValueOnce(oldRequest.promise).mockReturnValueOnce(newRequest.promise);

      await render(
        <StrictMode>
          <Harness />
        </StrictMode>,
      );
      expect(getSnapshot.mock.calls.map(([signal]) => signal?.aborted)).toEqual([true, false]);

      await act(async () => {
        if (outcome === 'resolved') oldRequest.resolve(household);
        else oldRequest.reject(new Error('Old request failed'));
      });
      expect(state).toMatchObject({ data: null, loading: true, error: '' });

      await act(async () => newRequest.resolve(updated));
      expect(state).toMatchObject({ data: updated, loading: false, error: '' });
    },
  );

  it('tải lại với AbortSignal đang hoạt động được truyền vào', async () => {
    await render();
    getSnapshot.mockResolvedValueOnce(updated);
    const { signal } = new AbortController();

    await act(async () => state.reload(signal));

    expect(getSnapshot).toHaveBeenLastCalledWith(signal);
    expect(state.data).toEqual(updated);
  });

  it('chặn lệnh run thứ hai khi đang xử lý, sau đó tải lại trước khi báo thành công', async () => {
    const work = deferred<void>();
    const reload = deferred<Household>();
    getSnapshot.mockResolvedValueOnce(household).mockReturnValueOnce(reload.promise);
    await render();

    let result!: Promise<boolean>;
    await act(async () => {
      result = state.run(() => work.promise, 'Settings saved');
    });
    expect(state).toMatchObject({ busy: true, notice: '', data: household });
    expect(getSnapshot).toHaveBeenCalledTimes(1);

    const duplicate = vi.fn(async () => undefined);
    await expect(state.run(duplicate, 'Duplicate')).resolves.toBe(false);
    expect(duplicate).not.toHaveBeenCalled();

    await act(async () => work.resolve(undefined));
    expect(getSnapshot).toHaveBeenLastCalledWith(undefined);
    expect(state).toMatchObject({ busy: true, notice: '', data: household });

    await act(async () => reload.resolve(updated));
    await expect(result).resolves.toBe(true);
    expect(state).toMatchObject({
      busy: false,
      notice: 'Settings saved',
      data: updated,
      error: '',
    });
  });

  it.each([
    [new Error('Write denied'), 'Write denied'],
    ['offline', 'Không lưu được. Hãy thử lại.'],
  ])(
    'báo lỗi khi thao tác ghi thất bại (%s), xóa notice cũ và cho phép thử lại',
    async (reason, message) => {
      await render();
      const work = vi.fn(async () => undefined);
      await act(async () => {
        await expect(state.run(work, 'First save succeeded')).resolves.toBe(true);
      });
      expect(state.notice).toBe('First save succeeded');

      await act(async () => {
        await expect(
          state.run(() => Promise.reject(reason), 'Second save succeeded'),
        ).resolves.toBe(false);
      });
      expect(getSnapshot).toHaveBeenCalledTimes(2);
      expect(state).toMatchObject({ error: message, notice: '', busy: false, data: household });

      await act(async () => {
        await expect(state.run(work, 'Retry succeeded')).resolves.toBe(true);
      });
      expect(state).toMatchObject({ error: '', notice: 'Retry succeeded', busy: false });
    },
  );

  it('báo lỗi khi làm mới thất bại mà không xóa snapshot trước đó hay hiển thị thông báo thành công', async () => {
    await render();
    getSnapshot.mockRejectedValueOnce(new Error('Refresh failed'));
    const work = vi.fn(async () => undefined);

    await act(async () => {
      await expect(state.run(work, 'Settings saved')).resolves.toBe(false);
    });

    expect(work).toHaveBeenCalledOnce();
    expect(getSnapshot).toHaveBeenCalledTimes(2);
    expect(state).toMatchObject({
      busy: false,
      error: 'Refresh failed',
      notice: '',
      data: household,
    });
  });
});
