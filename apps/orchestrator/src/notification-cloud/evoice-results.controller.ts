import { Controller, Get, Query, HttpCode } from '@nestjs/common';
import { Public } from '../auth/public.decorator';
import { EvoiceResultsService } from './evoice-results.service';

@Public()
@Controller('webhooks/evoice')
export class EvoiceResultsController {
  constructor(private readonly results: EvoiceResultsService) {}

  @Get()
  @HttpCode(202)
  async callback(@Query('ReferenceId') referenceId: unknown): Promise<void> {
    if (typeof referenceId === 'string') await this.results.callback(referenceId);
  }
}
