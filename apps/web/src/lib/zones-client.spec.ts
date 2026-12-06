import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateZoneRequest, UpdateZoneRequest, Zone } from '@/types';
import { apiFetch } from './api-client';
import { createZone, deleteZone, fetchZones, retryZoneSync, updateZone } from './zones-client';

vi.mock('./api-client', () => ({
  apiFetch: vi.fn(),
}));

const sampleZone: Zone = {
  id: 'zone-1',
  cameraId: 'cam-1',
  name: 'Cửa chính',
  slug: 'cua_chinh',
  zoneType: 'RESTRICTED',
  polygon: [
    [0.1, 0.1],
    [0.8, 0.1],
    [0.5, 0.9],
  ],
  minDwellSeconds: 3,
  activeFrom: null,
  activeTo: null,
  isEnabled: true,
};

describe('zones-client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fetches zones for an encoded camera id and defaults missing data to empty array', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce({ data: [sampleZone] });
    await expect(fetchZones('cam/1')).resolves.toEqual([sampleZone]);
    expect(apiFetch).toHaveBeenCalledWith('/cameras/cam%2F1/zones');

    vi.mocked(apiFetch).mockResolvedValueOnce({});
    await expect(fetchZones('cam-2')).resolves.toEqual([]);
    expect(apiFetch).toHaveBeenCalledWith('/cameras/cam-2/zones');
  });

  it('creates a zone with JSON POST body', async () => {
    const payload: CreateZoneRequest = {
      name: 'Cửa chính',
      slug: 'cua_chinh',
      zoneType: 'RESTRICTED',
      polygon: [
        [0.1, 0.1],
        [0.8, 0.1],
        [0.5, 0.9],
      ],
      minDwellSeconds: 3,
      activeFrom: null,
      activeTo: null,
    };
    vi.mocked(apiFetch).mockResolvedValueOnce(sampleZone);

    await expect(createZone('cam/1', payload)).resolves.toEqual(sampleZone);
    expect(apiFetch).toHaveBeenCalledWith('/cameras/cam%2F1/zones', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  });

  it('updates a zone with JSON PATCH body', async () => {
    const payload: UpdateZoneRequest = { name: 'Cửa sau', isEnabled: false };
    const updated = { ...sampleZone, ...payload };
    vi.mocked(apiFetch).mockResolvedValueOnce(updated);

    await expect(updateZone('zone/1', payload)).resolves.toEqual(updated);
    expect(apiFetch).toHaveBeenCalledWith('/zones/zone%2F1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  });

  it('deletes a zone via DELETE', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(undefined);

    await expect(deleteZone('zone/1')).resolves.toBeUndefined();
    expect(apiFetch).toHaveBeenCalledWith('/zones/zone%2F1', { method: 'DELETE' });
  });

  it('retries frigate sync via POST', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(undefined);

    await expect(retryZoneSync('cam/1')).resolves.toBeUndefined();
    expect(apiFetch).toHaveBeenCalledWith('/cameras/cam%2F1/frigate-sync/retry', {
      method: 'POST',
    });
  });
});
