import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AiResultOutboxService } from '../../../src/ai-results/ai-result-outbox.service';
import { AiResultsRepository } from '../../../src/ai-results/ai-results.repository';
import { EscalationEngineService } from '../../../src/escalation/escalation-engine.service';
import { EventsRepository } from '../../../src/events/events.repository';
import { EventsService } from '../../../src/events/events.service';

describe('AI result outbox (US-11)', () => {
  const eventId = '11111111-1111-4111-8111-111111111111';
  const messageId = '22222222-2222-4222-8222-222222222222';
  const candidate = {
    eventType: 'UNKNOWN_PERSON',
    resultId: '44444444-4444-4444-8444-444444444444',
    observationId: 'face-observation',
    processedAt: '2026-09-26T10:00:01.000Z',
    module: 'M1_FACE',
    label: 'UNKNOWN',
    confidence: 0.85,
    modelVersion: 'face-v1',
  };
  const escalationMessage = {
    id: messageId,
    event_id: eventId,
    aggregate_version: '1',
    message_type: 'evaluate-escalation',
    payload: { candidates: [candidate] },
  };
  const snapshot = {
    event_type: 'UNKNOWN_PERSON',
    status: 'DETECTED',
    detected_at: new Date('2026-09-26T10:00:00.000Z'),
    confidence: '0.850',
    ai_label: 'UNKNOWN',
    aggregate_version: '1',
  };
  const repository = {
    claimOutboxMessage: jest.fn(),
    findEscalationSnapshot: jest.fn(),
    markOutboxProcessed: jest.fn(),
    releaseOutboxMessage: jest.fn(),
  };
  const eventsRepository = { findEventSummaryById: jest.fn() };
  const eventsService = { toEventSummary: jest.fn(), emitEvent: jest.fn() };
  const escalationEngine = { evaluateAndTransition: jest.fn() };
  let worker: AiResultOutboxService;

  beforeEach(async () => {
    jest.clearAllMocks();
    repository.claimOutboxMessage.mockResolvedValueOnce(escalationMessage).mockResolvedValue(null);
    repository.findEscalationSnapshot.mockResolvedValue(snapshot);
    repository.markOutboxProcessed.mockResolvedValue(undefined);
    repository.releaseOutboxMessage.mockResolvedValue(undefined);
    escalationEngine.evaluateAndTransition.mockResolvedValue({ status: 'NOTIFIED' });
    const module = await Test.createTestingModule({
      providers: [
        AiResultOutboxService,
        { provide: ConfigService, useValue: { getOrThrow: (): string => '3' } },
        { provide: AiResultsRepository, useValue: repository },
        { provide: EventsRepository, useValue: eventsRepository },
        { provide: EventsService, useValue: eventsService },
        { provide: EscalationEngineService, useValue: escalationEngine },
      ],
    }).compile();
    worker = module.get(AiResultOutboxService);
  });

  it('chuyển đủ candidates và outbox ID cho state service', async () => {
    await worker.dispatchAvailable();

    expect(escalationEngine.evaluateAndTransition).toHaveBeenCalledWith(
      eventId,
      {
        eventType: 'UNKNOWN_PERSON',
        detectedAt: snapshot.detected_at,
        aiResults: [candidate],
        confidence: 0.85,
        aiLabel: 'UNKNOWN',
      },
      messageId,
    );
    expect(repository.markOutboxProcessed).not.toHaveBeenCalled();
  });

  it('bỏ qua bản đánh giá cũ khi event đã có aggregate mới hơn', async () => {
    repository.findEscalationSnapshot.mockResolvedValue({ ...snapshot, aggregate_version: '2' });

    await worker.dispatchAvailable();

    expect(escalationEngine.evaluateAndTransition).not.toHaveBeenCalled();
    expect(repository.markOutboxProcessed).toHaveBeenCalledWith(messageId);
  });

  it('giữ outbox để retry khi state service lỗi', async () => {
    escalationEngine.evaluateAndTransition.mockRejectedValue(new Error('database unavailable'));

    await worker.dispatchAvailable();

    expect(repository.releaseOutboxMessage).toHaveBeenCalledWith(
      messageId,
      3,
      'database unavailable',
    );
  });

  it('phát SSE sau khi bản đánh giá đã xử lý', async () => {
    const updateMessage = {
      ...escalationMessage,
      id: '33333333-3333-4333-8333-333333333333',
      message_type: 'event.updated',
      payload: { eventId, aggregateVersion: 1 },
    };
    repository.claimOutboxMessage
      .mockReset()
      .mockResolvedValueOnce(escalationMessage)
      .mockResolvedValueOnce(updateMessage)
      .mockResolvedValue(null);
    eventsRepository.findEventSummaryById.mockResolvedValue({
      id: eventId,
      camera_owner_user_id: 'camera-owner',
    });
    eventsService.toEventSummary.mockResolvedValue({ id: eventId, status: 'NOTIFIED' });

    await worker.dispatchAvailable();

    expect(eventsService.emitEvent).toHaveBeenCalledWith(
      { id: eventId, status: 'NOTIFIED' },
      'event.updated',
      ['camera-owner'],
    );
    expect(escalationEngine.evaluateAndTransition.mock.invocationCallOrder[0]).toBeLessThan(
      eventsService.emitEvent.mock.invocationCallOrder[0],
    );
  });

  it('validates config, lifecycle timer, wellness.identity, invalid payloads, skip statuses, and missing event errors', async () => {
    expect(
      () =>
        new AiResultOutboxService(
          { getOrThrow: (): string => '0' } as unknown as ConfigService,
          repository as unknown as AiResultsRepository,
          eventsRepository as unknown as EventsRepository,
          eventsService as unknown as EventsService,
          escalationEngine as unknown as EscalationEngineService,
        ),
    ).toThrow('phải là số nguyên dương.');

    // Lifecycle & re-entrancy guard
    jest.useFakeTimers();
    try {
      repository.claimOutboxMessage.mockResolvedValue(null);
      worker.onModuleInit();
      await jest.advanceTimersByTimeAsync(3);
      expect(repository.claimOutboxMessage).toHaveBeenCalled();
      worker.onModuleDestroy();
      worker.onModuleDestroy(); // no-op when timer already cleared
    } finally {
      jest.useRealTimers();
    }

    // Outer claimOutboxMessage error is caught and logged
    repository.claimOutboxMessage.mockReset().mockRejectedValueOnce(new Error('claim failed'));
    await expect(worker.dispatchAvailable()).resolves.toBeUndefined();

    // Re-entrancy guard skips concurrent dispatchAvailable
    Object.assign(worker, { isDispatching: true });
    repository.claimOutboxMessage.mockClear();
    await worker.dispatchAvailable();
    expect(repository.claimOutboxMessage).not.toHaveBeenCalled();
    Object.assign(worker, { isDispatching: false });

    // wellness.identity without optional wellnessSource -> releaseOutboxMessage
    const wellnessMsg = {
      id: messageId,
      event_id: eventId,
      aggregate_version: '1',
      message_type: 'wellness.identity',
      payload: { eventId },
    };
    repository.claimOutboxMessage
      .mockReset()
      .mockResolvedValueOnce(wellnessMsg)
      .mockResolvedValue(null);
    await worker.dispatchAvailable();
    expect(repository.releaseOutboxMessage).toHaveBeenCalledWith(
      messageId,
      3,
      'Wellness identity consumer unavailable',
    );

    // wellness.identity with wellnessSource -> associateIdentity + markOutboxProcessed
    const wellnessSource = { associateIdentity: jest.fn().mockResolvedValue(undefined) };
    const wellnessWorker = new AiResultOutboxService(
      { getOrThrow: (): string => '3' } as unknown as ConfigService,
      repository as unknown as AiResultsRepository,
      eventsRepository as unknown as EventsRepository,
      eventsService as unknown as EventsService,
      escalationEngine as unknown as EscalationEngineService,
      wellnessSource as never,
    );
    repository.claimOutboxMessage
      .mockReset()
      .mockResolvedValueOnce(wellnessMsg)
      .mockResolvedValue(null);
    await wellnessWorker.dispatchAvailable();
    expect(wellnessSource.associateIdentity).toHaveBeenCalledWith({ eventId });
    expect(repository.markOutboxProcessed).toHaveBeenCalledWith(messageId);

    // Missing escalation snapshot -> releaseOutboxMessage
    repository.claimOutboxMessage
      .mockReset()
      .mockResolvedValueOnce(escalationMessage)
      .mockResolvedValue(null);
    repository.findEscalationSnapshot.mockResolvedValueOnce(null);
    await worker.dispatchAvailable();
    expect(repository.releaseOutboxMessage).toHaveBeenLastCalledWith(
      messageId,
      3,
      expect.stringContaining(`Không tìm thấy event ${eventId}`),
    );

    // Invalid escalation candidate payloads
    for (const badPayload of [
      null,
      { candidates: 'not-array' },
      { candidates: [{ eventType: 'BAD_TYPE' }] },
    ]) {
      repository.claimOutboxMessage
        .mockReset()
        .mockResolvedValueOnce({ ...escalationMessage, payload: badPayload })
        .mockResolvedValue(null);
      repository.findEscalationSnapshot.mockResolvedValueOnce(snapshot);
      await worker.dispatchAvailable();
      expect(repository.releaseOutboxMessage).toHaveBeenLastCalledWith(
        messageId,
        3,
        expect.stringContaining('Outbox evaluate-escalation'),
      );
    }

    // Skips evaluation for NOTIFIED / AI_FAILED with 0 candidates
    repository.markOutboxProcessed.mockClear();
    repository.claimOutboxMessage
      .mockReset()
      .mockResolvedValueOnce(escalationMessage)
      .mockResolvedValueOnce({ ...escalationMessage, id: 'msg-2', payload: { candidates: [] } })
      .mockResolvedValue(null);
    repository.findEscalationSnapshot
      .mockResolvedValueOnce({ ...snapshot, status: 'NOTIFIED' })
      .mockResolvedValueOnce({ ...snapshot, status: 'AI_FAILED', confidence: null });
    await worker.dispatchAvailable();
    expect(repository.markOutboxProcessed).toHaveBeenCalledTimes(2);

    // dispatchEventUpdate missing event summary -> releaseOutboxMessage
    repository.claimOutboxMessage
      .mockReset()
      .mockResolvedValueOnce({ ...escalationMessage, message_type: 'event.updated' })
      .mockResolvedValue(null);
    repository.findEscalationSnapshot.mockResolvedValueOnce(snapshot);
    eventsRepository.findEventSummaryById.mockResolvedValueOnce(null);
    await worker.dispatchAvailable();
    expect(repository.releaseOutboxMessage).toHaveBeenLastCalledWith(
      messageId,
      3,
      expect.stringContaining(`Không tìm thấy event ${eventId}`),
    );
  });
});
