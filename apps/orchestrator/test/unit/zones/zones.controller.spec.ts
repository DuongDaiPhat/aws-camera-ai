import { ZonesController } from '../../../src/zones/zones.controller';
import type { CreateZoneDto } from '../../../src/zones/dto/create-zone.dto';
import type { UpdateZoneDto } from '../../../src/zones/dto/update-zone.dto';
import type { ZonesService } from '../../../src/zones/zones.service';

describe('ZonesController', () => {
  const sampleZone = {
    id: '22222222-2222-4222-8222-222222222222',
    cameraId: '11111111-1111-4111-8111-111111111111',
    name: 'Ban cong',
    slug: 'ban_cong',
    zoneType: 'RESTRICTED' as const,
    polygon: [
      [0.1, 0.1],
      [0.9, 0.1],
      [0.9, 0.9],
    ],
    minDwellSeconds: 2,
    activeFrom: '22:00',
    activeTo: '06:00',
    isEnabled: true,
  };

  function buildController() {
    const zonesService = {
      list: jest.fn().mockResolvedValue({ data: [sampleZone] }),
      create: jest.fn().mockResolvedValue(sampleZone),
      update: jest.fn().mockResolvedValue({ ...sampleZone, name: 'Updated' }),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    const controller = new ZonesController(zonesService as unknown as ZonesService);
    return { controller, zonesService };
  }

  it('delegates list, create, update, and delete to ZonesService', async () => {
    const { controller, zonesService } = buildController();
    const createDto: CreateZoneDto = {
      name: 'Ban cong',
      slug: 'ban_cong',
      zoneType: 'RESTRICTED',
      polygon: sampleZone.polygon,
    };
    const updateDto: UpdateZoneDto = { name: 'Updated' };

    await expect(controller.list(sampleZone.cameraId)).resolves.toEqual({ data: [sampleZone] });
    expect(zonesService.list).toHaveBeenCalledWith(sampleZone.cameraId);

    await expect(controller.create(sampleZone.cameraId, createDto)).resolves.toEqual(sampleZone);
    expect(zonesService.create).toHaveBeenCalledWith(sampleZone.cameraId, createDto);

    await expect(controller.update(sampleZone.id, updateDto)).resolves.toEqual({
      ...sampleZone,
      name: 'Updated',
    });
    expect(zonesService.update).toHaveBeenCalledWith(sampleZone.id, updateDto);

    await expect(controller.delete(sampleZone.id)).resolves.toBeUndefined();
    expect(zonesService.delete).toHaveBeenCalledWith(sampleZone.id);
  });
});
