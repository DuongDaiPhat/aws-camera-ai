// @vitest-environment jsdom
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import {
  degraded,
  host,
  mount,
  overview,
  request,
  setupAdminViewTest,
} from './__tests__/admin-test-fixtures';
import { AdminStatusStrip } from './index';

setupAdminViewTest();

it('refreshes the status strip every 30 seconds, retains its last result on failure, and stops on unmount', async () => {
  vi.useFakeTimers();
  request
    .mockResolvedValueOnce(overview)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(degraded);
  await mount(<AdminStatusStrip />);
  expect(host.textContent).toContain('API: OK');
  expect(host.textContent).toContain('Lỗi 24h: 0');
  await act(async () => vi.advanceTimersByTimeAsync(29_999));
  expect(request).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(request).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain('API: OK');
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  for (const label of ['API', 'DB', 'AI', 'Storage'])
    expect(host.textContent).toContain(`${label}: ERR`);
  expect(host.textContent).toContain('Lỗi 24h: 6');
  await mount(<></>);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(request).toHaveBeenCalledTimes(3);
});
