import { CloudQueueController } from '../../../src/cloud-queue/cloud-queue.controller';
import type { CloudQueueService } from '../../../src/cloud-queue/cloud-queue.service';

describe('CloudQueueController', () => {
  it('delegates faceContext and cacheFaceResult to CloudQueueService', async () => {
    const jobId = '44444444-4444-4444-8444-444444444444';
    const ctx = { envelope: {}, cached_result: null, mappings: {}, collection_face_count: 0 };
    const cached = { type: 'face.result' };
    const service = {
      faceContext: jest.fn().mockResolvedValue(ctx),
      cacheFaceResult: jest.fn().mockResolvedValue(cached),
    };
    const controller = new CloudQueueController(service as unknown as CloudQueueService);

    await expect(controller.context(jobId)).resolves.toBe(ctx);
    expect(service.faceContext).toHaveBeenCalledWith(jobId);

    const body = { type: 'face.result' };
    await expect(controller.cache(jobId, body)).resolves.toBe(cached);
    expect(service.cacheFaceResult).toHaveBeenCalledWith(jobId, body);
  });
});
