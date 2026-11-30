import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import {
  TelegramLinkService,
  hashTelegramLinkToken,
} from '../src/notifications/telegram/telegram-link.service';
import { TelegramLinkRepository } from '../src/notifications/telegram/telegram-link.repository';

describe('TelegramLinkService', () => {
  const repository = {
    create: jest.fn(),
    createForMember: jest.fn(),
    createGroupLink: jest.fn(),
    consume: jest.fn(),
  };
  let service: TelegramLinkService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        TelegramLinkService,
        { provide: TelegramLinkRepository, useValue: repository },
        {
          provide: ConfigService,
          useValue: new ConfigService({ TELEGRAM_BOT_USERNAME: '@CameraAiFamilyBot' }),
        },
      ],
    }).compile();
    service = module.get(TelegramLinkService);
  });

  it('chỉ lưu hash của token liên kết và trả token thô kèm deepLink một lần cho user đã đăng nhập', async () => {
    repository.create.mockResolvedValue(new Date('2026-09-24T10:10:00Z'));

    const result = await service.create('11111111-1111-1111-1111-111111111111');

    expect(result.linkToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(result.deepLink).toBe(`https://t.me/CameraAiFamilyBot?start=join_${result.linkToken}`);
    expect(repository.create).toHaveBeenCalledWith(
      '11111111-1111-1111-1111-111111111111',
      hashTelegramLinkToken(result.linkToken),
    );
    expect(repository.create.mock.calls[0][1]).not.toBe(result.linkToken);
  });

  it('tạo deepLink startgroup cho chủ hộ gắn nhóm Telegram gia đình', async () => {
    repository.createGroupLink.mockResolvedValue(new Date('2026-09-24T10:10:00Z'));

    const result = await service.createGroupLink('11111111-1111-1111-1111-111111111111');

    expect(result.deepLink).toBe(
      `https://t.me/CameraAiFamilyBot?startgroup=grp_${result.linkToken}&admin=invite_users`,
    );
    expect(repository.createGroupLink).toHaveBeenCalledWith(
      '11111111-1111-1111-1111-111111111111',
      hashTelegramLinkToken(result.linkToken),
    );
  });

  it('tạo deepLink QR cho thành viên trong hộ gia đình', async () => {
    repository.createForMember.mockResolvedValue(new Date('2026-09-24T10:10:00Z'));

    const result = await service.createForMember(
      '11111111-1111-1111-1111-111111111111',
      '22222222-2222-2222-2222-222222222222',
    );

    expect(result.deepLink).toBe(`https://t.me/CameraAiFamilyBot?start=join_${result.linkToken}`);
    expect(repository.createForMember).toHaveBeenCalledWith(
      '11111111-1111-1111-1111-111111111111',
      '22222222-2222-2222-2222-222222222222',
      hashTelegramLinkToken(result.linkToken),
    );
  });

  it('không đưa token sai định dạng vào truy vấn DB', async () => {
    await expect(service.consume('bad', '12345', '12345')).resolves.toBe(false);
    expect(repository.consume).not.toHaveBeenCalled();
  });
});
