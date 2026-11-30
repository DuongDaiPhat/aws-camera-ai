import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AuthenticatedRequest } from '../../auth/jwt-auth.guard';
import type { HouseholdTelegramGroup } from './telegram-link.repository';
import { TelegramLinkService, type TelegramLinkPayload } from './telegram-link.service';

@ApiTags('household')
@Controller('household/telegram')
export class TelegramHouseholdController {
  constructor(private readonly links: TelegramLinkService) {}

  @Get('group')
  @ApiBearerAuth('bearer')
  @ApiOperation({ summary: 'Lấy trạng thái nhóm Telegram gia đình hiện tại' })
  @ApiResponse({ status: 200, description: 'Thông tin nhóm Telegram của hộ gia đình' })
  async getGroup(@Req() request: AuthenticatedRequest): Promise<HouseholdTelegramGroup> {
    const userId = request.auth?.sub;
    if (!userId) throw new UnauthorizedException();
    return this.links.getHouseholdGroup(userId);
  }

  @Post('group-link')
  @HttpCode(201)
  @ApiBearerAuth('bearer')
  @ApiOperation({ summary: 'Tạo mã và Deep Link gắn nhóm Telegram gia đình (chủ hộ)' })
  @ApiResponse({ status: 201, description: 'Deep Link gắn nhóm có hiệu lực 10 phút' })
  async createGroupLink(@Req() request: AuthenticatedRequest): Promise<TelegramLinkPayload> {
    const userId = request.auth?.sub;
    if (!userId) throw new UnauthorizedException();
    return this.links.createGroupLink(userId);
  }

  @Delete('group-link')
  @HttpCode(204)
  @ApiBearerAuth('bearer')
  @ApiOperation({ summary: 'Hủy liên kết nhóm Telegram gia đình (chủ hộ)' })
  @ApiResponse({ status: 204, description: 'Đã hủy liên kết nhóm' })
  async unlinkGroup(@Req() request: AuthenticatedRequest): Promise<void> {
    const userId = request.auth?.sub;
    if (!userId) throw new UnauthorizedException();
    await this.links.unlinkHouseholdGroup(userId);
  }

  @Post('members/:memberId/link')
  @HttpCode(201)
  @ApiBearerAuth('bearer')
  @ApiOperation({ summary: 'Chủ hộ tạo QR liên kết Telegram cho một thành viên trong gia đình' })
  @ApiResponse({ status: 201, description: 'Mã liên kết và Deep Link cho thành viên' })
  async createMemberLink(
    @Req() request: AuthenticatedRequest,
    @Param('memberId', new ParseUUIDPipe()) memberId: string,
  ): Promise<TelegramLinkPayload> {
    const userId = request.auth?.sub;
    if (!userId) throw new UnauthorizedException();
    return this.links.createForMember(userId, memberId);
  }
}
