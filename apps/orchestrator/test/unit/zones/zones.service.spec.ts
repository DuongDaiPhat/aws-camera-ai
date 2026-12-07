import { ConflictException, NotFoundException } from '@nestjs/common';
import type { CreateZoneDto } from '../../../src/zones/dto/create-zone.dto';
import type { UpdateZoneDto } from '../../../src/zones/dto/update-zone.dto';
import type { FrigateConfigSyncWorker } from '../../../src/zones/frigate-config-sync.worker';
import { ZoneScheduleService } from '../../../src/zones/zone-schedule.service';
import type { ZoneRecord, ZonesRepository } from '../../../src/zones/zones.repository';
import { ZonesService } from '../../../src/zones/zones.service';

describe('ZonesService', () => {
  const cameraId = '11111111-1111-4111-8111-111111111111';
  const zoneId = '22222222-2222-4222-8222-222222222222';
  const baseRecord: ZoneRecord = {
    id: zoneId,
    camera_id: cameraId,
    name: 'Cua sau',
    slug: 'cua_sau',
    zone_type: 'RESTRICTED',
    polygon: [
      [0.1, 0.1],
      [0.8, 0.1],
      [0.8, 0.8],
    ],
    min_dwell_seconds: 3,
    active_from: '22:00',
    active_to: '06:00',
    is_enabled: true,
  };

  function makeHarness() {
    const zonesRepository = {
      cameraExists: jest.fn().mockResolvedValue(true),
      listByCameraId: jest.fn().mockResolvedValue([baseRecord]),
      findById: jest.fn().mockResolvedValue(baseRecord),
      create: jest.fn().mockResolvedValue({ zone: baseRecord, version: 2 }),
      update: jest.fn().mockResolvedValue({ zone: baseRecord, version: 3 }),
      delete: jest.fn().mockResolvedValue({ cameraId, version: 4 }),
    };
    const scheduleService = new ZoneScheduleService();
    const validateSpy = jest.spyOn(scheduleService, 'validate');
    const syncWorker = {
      enqueue: jest.fn(),
    };

    const service = new ZonesService(
      zonesRepository as unknown as ZonesRepository,
      scheduleService,
      syncWorker as unknown as FrigateConfigSyncWorker,
    );
    return { service, zonesRepository, validateSpy, syncWorker };
  }

  it('lists mapped zones and throws NotFoundException when camera does not exist', async () => {
    const { service, zonesRepository } = makeHarness();
    zonesRepository.listByCameraId.mockResolvedValueOnce([
      { ...baseRecord, active_from: '22:00:00', active_to: '06:00:00' },
      { ...baseRecord, id: 'z2', active_from: null, active_to: null },
    ]);

    const res = await service.list(cameraId);
    expect(res.data).toHaveLength(2);
    expect(res.data[0]).toMatchObject({
      id: zoneId,
      cameraId,
      activeFrom: '22:00',
      activeTo: '06:00',
    });
    expect(res.data[1]).toMatchObject({ activeFrom: null, activeTo: null });

    zonesRepository.cameraExists.mockResolvedValueOnce(false);
    await expect(service.list(cameraId)).rejects.toThrow(NotFoundException);
  });

  it('creates zones with defaults and explicit fields, triggers sync, and maps 23505 conflicts', async () => {
    const { service, zonesRepository, validateSpy, syncWorker } = makeHarness();
    const dto: CreateZoneDto = {
      name: 'Cua sau',
      slug: 'cua_sau',
      zoneType: 'RESTRICTED',
      polygon: baseRecord.polygon,
    };

    const created = await service.create(cameraId, dto);
    expect(validateSpy).toHaveBeenCalledWith({ activeFrom: null, activeTo: null });
    expect(zonesRepository.create).toHaveBeenCalledWith(cameraId, {
      name: 'Cua sau',
      slug: 'cua_sau',
      zoneType: 'RESTRICTED',
      polygon: baseRecord.polygon,
      minDwellSeconds: 2,
      activeFrom: null,
      activeTo: null,
      isEnabled: true,
    });
    expect(syncWorker.enqueue).toHaveBeenCalledWith(cameraId);
    expect(created.id).toBe(zoneId);

    await service.create(cameraId, {
      ...dto,
      minDwellSeconds: 10,
      activeFrom: '22:00',
      activeTo: '06:00',
      isEnabled: false,
    });
    expect(zonesRepository.create).toHaveBeenLastCalledWith(cameraId, {
      name: 'Cua sau',
      slug: 'cua_sau',
      zoneType: 'RESTRICTED',
      polygon: baseRecord.polygon,
      minDwellSeconds: 10,
      activeFrom: '22:00',
      activeTo: '06:00',
      isEnabled: false,
    });

    zonesRepository.cameraExists.mockResolvedValueOnce(false);
    await expect(service.create(cameraId, dto)).rejects.toThrow(NotFoundException);

    zonesRepository.create.mockRejectedValueOnce({ code: '23505' });
    await expect(service.create(cameraId, dto)).rejects.toThrow(ConflictException);

    zonesRepository.create.mockRejectedValueOnce(new Error('db down'));
    await expect(service.create(cameraId, dto)).rejects.toThrow('db down');

    zonesRepository.create.mockRejectedValueOnce('string-failure');
    await expect(service.create(cameraId, dto)).rejects.toBe('string-failure');
  });

  it('updates zones, handles missing rows, preserves/overrides fields, and maps conflicts', async () => {
    const { service, zonesRepository, syncWorker } = makeHarness();

    zonesRepository.findById.mockResolvedValueOnce(null);
    await expect(service.update(zoneId, { name: 'Moi' })).rejects.toThrow(NotFoundException);

    const emptyUpdate: UpdateZoneDto = {};
    await service.update(zoneId, emptyUpdate);
    expect(zonesRepository.update).toHaveBeenCalledWith(zoneId, {
      name: baseRecord.name,
      zoneType: baseRecord.zone_type,
      polygon: baseRecord.polygon,
      minDwellSeconds: baseRecord.min_dwell_seconds,
      activeFrom: '22:00',
      activeTo: '06:00',
      isEnabled: true,
    });
    expect(syncWorker.enqueue).toHaveBeenCalledWith(cameraId);

    const explicitDto: UpdateZoneDto = {
      name: 'San',
      zoneType: 'REST_AREA',
      polygon: [
        [0.2, 0.2],
        [0.7, 0.2],
        [0.7, 0.7],
      ],
      minDwellSeconds: 5,
      activeFrom: null,
      activeTo: null,
      isEnabled: false,
    };
    await service.update(zoneId, explicitDto);
    expect(zonesRepository.update).toHaveBeenLastCalledWith(zoneId, {
      name: 'San',
      zoneType: 'REST_AREA',
      polygon: explicitDto.polygon,
      minDwellSeconds: 5,
      activeFrom: null,
      activeTo: null,
      isEnabled: false,
    });

    zonesRepository.update.mockResolvedValueOnce(null);
    await expect(service.update(zoneId, { name: 'Missing after lock' })).rejects.toThrow(
      NotFoundException,
    );

    zonesRepository.update.mockRejectedValueOnce({ code: '23505' });
    await expect(service.update(zoneId, { name: 'Dup' })).rejects.toThrow(ConflictException);

    zonesRepository.update.mockRejectedValueOnce(new Error('timeout'));
    await expect(service.update(zoneId, { name: 'Err' })).rejects.toThrow('timeout');
  });

  it('deletes existing zones and throws NotFoundException when missing', async () => {
    const { service, zonesRepository, syncWorker } = makeHarness();
    await service.delete(zoneId);
    expect(syncWorker.enqueue).toHaveBeenCalledWith(cameraId);

    zonesRepository.delete.mockResolvedValueOnce(null);
    await expect(service.delete(zoneId)).rejects.toThrow(NotFoundException);
  });
});
