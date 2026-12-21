import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'node:crypto';
import { vietnamMobile } from './notification-cloud.config';

const SMS_API = 'https://rest.esms.vn/MainService.svc/json/SendMultipleMessage_V4_post_json/';

@Injectable()
export class PhoneOtpProvider {
  private readonly key: string;
  private readonly secret: string;
  private readonly brand: string;
  private readonly template: string;
  private readonly hmacSecret: string;
  readonly enabled: boolean;

  constructor(config: ConfigService) {
    const get = (name: string) => config.get<string>(name)?.trim() ?? '';
    this.key = get('ESMS_OTP_API_KEY') || get('EVOICE_API_KEY');
    this.secret = get('ESMS_OTP_SECRET_KEY') || get('EVOICE_SECRET_KEY');
    this.brand = get('ESMS_OTP_BRANDNAME');
    this.template = get('ESMS_OTP_TEMPLATE');
    this.hmacSecret = get('PHONE_OTP_HMAC_SECRET');
    this.enabled =
      get('ESMS_OTP_ENABLED') === 'true' &&
      !!this.key &&
      !!this.secret &&
      !!this.brand &&
      this.template.split('{OTP}').length === 2 &&
      this.template.length <= 160 &&
      this.hmacSecret.length >= 32;
  }

  hash(user: string, registration: string, code: string): string {
    return createHmac('sha256', this.hmacSecret)
      .update(`${user}:${registration}:${code}`)
      .digest('hex');
  }

  async send(phone: string, code: string, requestId: string): Promise<void> {
    if (!this.enabled || !vietnamMobile.test(phone)) throw new Error('OTP provider unavailable');
    const response = await fetch(SMS_API, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ApiKey: this.key,
        SecretKey: this.secret,
        Brandname: this.brand,
        Phone: `0${phone.slice(3)}`,
        Content: this.template.replace('{OTP}', code),
        SmsType: '2',
        IsUnicode: '0',
        Sandbox: '0',
        RequestId: requestId,
      }),
    });
    if (!response.ok) throw new Error('OTP provider unavailable');
    const result: unknown = await response.json();
    if (
      !result ||
      typeof result !== 'object' ||
      !('CodeResult' in result) ||
      String(result.CodeResult) !== '100' ||
      !('SMSID' in result) ||
      typeof result.SMSID !== 'string' ||
      !result.SMSID.trim()
    ) {
      throw new Error('OTP provider did not accept request');
    }
  }
}
