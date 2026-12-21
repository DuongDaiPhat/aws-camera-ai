import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { NotificationCloudController } from './notification-cloud.controller';
import { NotificationCloudService } from './notification-cloud.service';
import { NotificationSettingsController } from './notification-settings.controller';
import { EmailNotificationSettingsService } from './email-notification-settings.service';
import { PhoneNotificationSettingsService } from './phone-notification-settings.service';
import { PhoneOtpProvider } from './phone-otp.provider';
import { NotificationRegistrationProvider } from './notification-registration.provider';
import { EvoiceResultsController } from './evoice-results.controller';
import { EvoiceResultsProvider } from './evoice-results.provider';
import { EvoiceResultsService } from './evoice-results.service';

@Module({
  imports: [DatabaseModule],
  controllers: [
    NotificationCloudController,
    NotificationSettingsController,
    EvoiceResultsController,
  ],
  providers: [
    NotificationCloudService,
    EmailNotificationSettingsService,
    PhoneNotificationSettingsService,
    PhoneOtpProvider,
    NotificationRegistrationProvider,
    EvoiceResultsProvider,
    EvoiceResultsService,
  ],
  exports: [NotificationCloudService],
})
export class NotificationCloudModule {}
