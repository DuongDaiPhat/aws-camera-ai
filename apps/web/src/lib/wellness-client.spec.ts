import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  confirmWellnessCheck,
  createWellnessSchedule,
  deleteWellnessSchedule,
  listWellnessChecks,
  listWellnessSchedules,
  updateWellnessSchedule,
} from './wellness-client';
import { apiFetch } from './api-client';

vi.mock('./api-client', () => ({
  apiFetch: vi.fn(),
}));

const apiFetchMock = vi.mocked(apiFetch);

describe('wellness-client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists wellness schedules', async () => {
    apiFetchMock.mockResolvedValueOnce({ data: [] });
    await expect(listWellnessSchedules()).resolves.toEqual({ data: [] });
    expect(apiFetchMock).toHaveBeenCalledWith('/wellness-schedules');
  });

  it('lists wellness checks with default and custom page', async () => {
    apiFetchMock.mockResolvedValueOnce({ data: [], total: 0 });
    await listWellnessChecks();
    expect(apiFetchMock).toHaveBeenCalledWith('/wellness-checks?page=1&pageSize=20');

    apiFetchMock.mockResolvedValueOnce({ data: [], total: 0 });
    await listWellnessChecks(3);
    expect(apiFetchMock).toHaveBeenCalledWith('/wellness-checks?page=3&pageSize=20');
  });

  it('creates, updates, deletes schedules and confirms wellness check', async () => {
    apiFetchMock.mockResolvedValue({ id: 's1' });
    const createPayload = {
      residentUserId: 'res-1',
      name: 'Morning',
      checkAt: '08:00',
      daysOfWeek: [1, 2, 3],
      lookbackHours: 12,
      graceSeconds: 300,
      cameraIds: [],
      timezone: 'Asia/Ho_Chi_Minh',
      isEnabled: true,
    };
    await createWellnessSchedule(createPayload);
    expect(apiFetchMock).toHaveBeenCalledWith('/wellness-schedules', {
      method: 'POST',
      body: JSON.stringify(createPayload),
    });

    await updateWellnessSchedule('sch/1', { name: 'Evening' });
    expect(apiFetchMock).toHaveBeenCalledWith('/wellness-schedules/sch%2F1', {
      method: 'PATCH',
      body: JSON.stringify({ name: 'Evening' }),
    });

    await deleteWellnessSchedule('sch/1');
    expect(apiFetchMock).toHaveBeenCalledWith('/wellness-schedules/sch%2F1', {
      method: 'DELETE',
    });

    const confirmPayload = { commandId: 'cmd-1', response: 'IM_OK' as const };
    await confirmWellnessCheck('chk/1', confirmPayload);
    expect(apiFetchMock).toHaveBeenCalledWith('/wellness-checks/chk%2F1/confirm', {
      method: 'POST',
      body: JSON.stringify(confirmPayload),
    });
  });
});
