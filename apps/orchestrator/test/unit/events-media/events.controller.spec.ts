import { Test, TestingModule } from '@nestjs/testing';
import { HttpStatus, UnauthorizedException } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import type { AuthenticatedRequest } from '../../../src/auth/jwt-auth.guard';
import { of } from 'rxjs';
import { EventsController } from '../../../src/events/events.controller';
import { EventsService } from '../../../src/events/events.service';

describe('EventsController (US-06)', () => {
  let controller: EventsController;
  let service: jest.Mocked<EventsService>;

  beforeEach(async () => {
    const mockEventsService = {
      listEvents: jest.fn(),
      streamEvents: jest.fn(),
      getEvent: jest.fn(),
      listEventNotifications: jest.fn(),
      getStats: jest.fn(),
      confirmEvent: jest.fn(),
      closeEvent: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [EventsController],
      providers: [{ provide: EventsService, useValue: mockEventsService }],
    }).compile();

    controller = module.get<EventsController>(EventsController);
    service = module.get(EventsService);
  });

  it('listEvents goi service va tra ve ket qua', async () => {
    const mockResponse = {
      data: [],
      meta: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
    };
    service.listEvents.mockResolvedValueOnce(mockResponse);

    const query = { page: 1, pageSize: 20 };
    const result = await controller.listEvents(query);

    expect(service.listEvents).toHaveBeenCalledWith(query);
    expect(result).toBe(mockResponse);
  });

  it('delegates authenticated notification reads and rejects absent claims', async () => {
    const request = { auth: { sub: 'user-1' } } as AuthenticatedRequest;
    service.listEventNotifications.mockResolvedValueOnce({ data: [] });
    await expect(controller.listEventNotifications('event-1', request)).resolves.toEqual({
      data: [],
    });
    expect(service.listEventNotifications).toHaveBeenCalledWith('event-1', request.auth);
    expect(() => controller.listEventNotifications('event-1', {} as AuthenticatedRequest)).toThrow(
      UnauthorizedException,
    );
  });

  it('streamEvents goi service streamEvents va tra ve observable', async () => {
    const mockObservable = of({ type: 'event.created', data: '{}' });
    service.streamEvents.mockResolvedValueOnce(mockObservable);

    const result$ = await controller.streamEvents('token-xyz');
    expect(service.streamEvents).toHaveBeenCalledWith('token-xyz');

    result$.subscribe((val) => {
      expect(val.type).toBe('event.created');
    });
  });

  it('confirmEvent goi service confirmEvent voi userId va dto', async () => {
    const mockResult = {
      id: 'conf-1',
      eventId: 'evt-1',
      phase: 'INITIAL' as const,
      response: 'IM_OK' as const,
      channel: 'DASHBOARD' as const,
      confirmedByName: 'Admin',
      note: 'Ổn',
      respondedAt: new Date().toISOString(),
      resultingStatus: 'RESOLVED' as const,
    };
    service.confirmEvent.mockResolvedValueOnce(mockResult);

    const mockReq = { auth: { sub: 'user-1' } } as any;
    const dto = { response: 'IM_OK' as const, note: 'Ổn' };

    const result = await controller.confirmEvent('evt-1', dto, mockReq);
    expect(service.confirmEvent).toHaveBeenCalledWith('evt-1', 'user-1', dto);
    expect(result).toBe(mockResult);
  });

  it('closeEvent goi service closeEvent voi userId va dto', async () => {
    const mockResult = {
      id: 'conf-2',
      eventId: 'evt-1',
      phase: 'EMERGENCY' as const,
      response: 'ACKNOWLEDGED' as const,
      channel: 'DASHBOARD' as const,
      confirmedByName: 'Admin',
      note: 'Xong',
      respondedAt: new Date().toISOString(),
      resultingStatus: 'CLOSED' as const,
    };
    service.closeEvent.mockResolvedValueOnce(mockResult);

    const mockReq = { auth: { sub: 'user-1' } } as any;
    const dto = { note: 'Xong' };

    const result = await controller.closeEvent('evt-1', dto, mockReq);
    expect(service.closeEvent).toHaveBeenCalledWith('evt-1', 'user-1', dto);
    expect(result).toBe(mockResult);
  });

  it('closeEvent and confirmEvent declare HTTP 200 OK status metadata', () => {
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, EventsController.prototype.closeEvent)).toBe(
      HttpStatus.OK,
    );
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, EventsController.prototype.confirmEvent)).toBe(
      HttpStatus.OK,
    );
  });

  it('routes getEventStats, getEvent, triggerSos, and optional request auth cleanly', async () => {
    const req = { auth: { sub: 'user-2' } } as AuthenticatedRequest;
    service.listEvents.mockResolvedValueOnce({
      data: [],
      meta: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
    });
    await controller.listEvents({ page: 1, pageSize: 20 }, req);
    expect(service.listEvents).toHaveBeenLastCalledWith({ page: 1, pageSize: 20 }, req.auth);

    service.getStats.mockResolvedValueOnce({ totalEvents: 0 } as never);
    await controller.getEventStats({ windowHours: 24 }, req);
    expect(service.getStats).toHaveBeenCalledWith(24, req.auth);

    service.getStats.mockResolvedValueOnce({ totalEvents: 1 } as never);
    await controller.getEventStats({ windowHours: 12 });
    expect(service.getStats).toHaveBeenLastCalledWith(12);

    service.getEvent.mockResolvedValueOnce({ id: 'evt-1' } as never);
    await controller.getEvent('evt-1', req);
    expect(service.getEvent).toHaveBeenCalledWith('evt-1', req.auth);

    service.getEvent.mockResolvedValueOnce({ id: 'evt-2' } as never);
    await controller.getEvent('evt-2');
    expect(service.getEvent).toHaveBeenLastCalledWith('evt-2');

    (service as unknown as { triggerSos: jest.Mock }).triggerSos = jest
      .fn()
      .mockResolvedValueOnce({ id: 'sos-1' });
    await expect(controller.triggerSos({ note: 'Help' }, req)).resolves.toEqual({ id: 'sos-1' });
    await expect(controller.triggerSos({}, {} as AuthenticatedRequest)).resolves.toBeUndefined();
  });

  it('validates GetEventStatsQueryDto and ListEventsQueryDto transforms', async () => {
    const { plainToInstance } = await import('class-transformer');
    const { GetEventStatsQueryDto } =
      await import('../../../src/events/dto/get-event-stats-query.dto');
    const { ListEventsQueryDto } = await import('../../../src/events/dto/list-events-query.dto');

    const statsDto = plainToInstance(GetEventStatsQueryDto, { windowHours: '48' });
    expect(statsDto.windowHours).toBe(48);

    const listDto = plainToInstance(ListEventsQueryDto, {
      page: '2',
      pageSize: '10',
      eventType: 'FALL_DETECTED',
      status: ['DETECTED'],
      priority: 'P1',
      urgentFirst: 'false',
    });
    expect(listDto.page).toBe(2);
    expect(listDto.pageSize).toBe(10);
    expect(listDto.eventType).toEqual(['FALL_DETECTED']);
    expect(listDto.status).toEqual(['DETECTED']);
    expect(listDto.priority).toEqual(['P1']);
    expect(listDto.urgentFirst).toBe(false);
  });
});
