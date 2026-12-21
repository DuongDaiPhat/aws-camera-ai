import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type EvoiceOutcome =
  'ANSWERED_CONFIRMED' | 'ANSWERED_NO_INPUT' | 'NO_ANSWER_OR_FAILED' | 'UNKNOWN';
export interface EvoiceObservation {
  outcome: EvoiceOutcome;
  durationSeconds: number | null;
}

export const evoiceCallId = /^[A-Za-z0-9_-]{1,128}$/;
const statusUrl = 'https://voiceapi.esms.vn/MainService.svc/json/GetSendStatus';

export function parseEvoiceStatus(value: unknown): EvoiceObservation {
  if (!value || typeof value !== 'object') throw new Error('Invalid eVoice status response');
  const data = value as Record<string, unknown>;
  if (String(data.CodeResponse) !== '100') throw new Error('eVoice call status unavailable');
  const status = String(data.callstatus ?? '')
    .toUpperCase()
    .replace(/\s/g, '');
  const duration = String(data.callduration ?? '');
  const durationSeconds = /^\d{1,8}$/.test(duration) ? Number(duration) : null;
  let outcome: EvoiceOutcome = 'UNKNOWN';
  if (status === 'ANSWERED') {
    outcome = data.ivr === '1' || data.ivr === 1 ? 'ANSWERED_CONFIRMED' : 'ANSWERED_NO_INPUT';
  } else if (status === 'NOANSWER' || status === 'NOANSWERED') {
    outcome = 'NO_ANSWER_OR_FAILED';
  }
  return { outcome, durationSeconds };
}

@Injectable()
export class EvoiceResultsProvider {
  private readonly key: string | undefined;
  private readonly secret: string | undefined;
  private readonly timeout: number;

  constructor(config: ConfigService) {
    this.key = config.get<string>('EVOICE_API_KEY')?.trim();
    this.secret = config.get<string>('EVOICE_SECRET_KEY')?.trim();
    this.timeout = Number(config.get<string>('EVOICE_HTTP_TIMEOUT_SECONDS') || '4');
    if (!Number.isInteger(this.timeout) || this.timeout < 1 || this.timeout > 4) {
      throw new Error('EVOICE_HTTP_TIMEOUT_SECONDS must be between 1 and 4');
    }
  }

  get enabled(): boolean {
    return Boolean(this.key && this.secret);
  }

  async lookup(providerId: string): Promise<EvoiceObservation> {
    if (!this.enabled || !evoiceCallId.test(providerId)) throw new Error('Invalid eVoice lookup');
    const query = new URLSearchParams({
      ApiKey: this.key!,
      SecretKey: this.secret!,
      ReferenceId: providerId,
    });
    const response = await fetch(statusUrl + '?' + query, {
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeout * 1000),
    });
    if (!response.ok) throw new Error('eVoice lookup rejected');
    return parseEvoiceStatus(await response.json());
  }
}
