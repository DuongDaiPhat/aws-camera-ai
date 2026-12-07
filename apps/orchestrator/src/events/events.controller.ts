import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Sse,
  UseGuards,
  MessageEvent,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Observable } from 'rxjs';
import { Public } from '../auth/public.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import type { AuthenticatedRequest } from '../auth/jwt-auth.guard';
import { CheckResourceAccess } from '../auth/resource-access.guard';
import { EventsService } from './events.service';
import { ListEventsQueryDto } from './dto/list-events-query.dto';
import { GetEventStatsQueryDto } from './dto/get-event-stats-query.dto';
import { PaginatedEventsResponseDto } from './dto/event-summary-response.dto';
import { EventDetailDto } from './dto/event-detail-response.dto';
import { EventStatsResponseDto } from './dto/event-stats-response.dto';
import { ConfirmEventDto, CloseEventDto } from './dto/confirm-event.dto';
import { ConfirmationResponseDto } from './dto/confirmation-response.dto';
import { SosHelpDto } from './dto/sos-help.dto';
import { EventSummaryDto } from './dto/event-summary-response.dto';

@ApiTags('events')
@ApiBearerAuth('bearer')
@CheckResourceAccess('eventId')
@Controller('events')
export class EventsController {
  constructor(private readonly eventsService: EventsService) {}

  @Get()
  @ApiOperation({
    summary: 'Danh sách sự kiện có lọc và phân trang (US-06, US-21)',
    description: 'Mặc định sắp xếp theo detectedAt giảm dần, trả về 20 sự kiện mới nhất.',
  })
  @ApiResponse({ status: 200, type: PaginatedEventsResponseDto })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  async listEvents(
    @Query() query: ListEventsQueryDto,
    @Req() req?: AuthenticatedRequest,
  ): Promise<PaginatedEventsResponseDto> {
    return req
      ? this.eventsService.listEvents(query, req.auth)
      : this.eventsService.listEvents(query);
  }

  // Phải khai báo TRƯỚC `:eventId`, nếu không Nest sẽ coi "stats" là một eventId.
  @Get('stats')
  @ApiOperation({
    summary: 'Số liệu tổng hợp cho dashboard (US-06)',
    description: 'FR-DSH-01 — đếm sự kiện và camera trong cửa sổ windowHours giờ gần nhất.',
  })
  @ApiResponse({ status: 200, type: EventStatsResponseDto })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  async getEventStats(
    @Query() query: GetEventStatsQueryDto,
    @Req() req?: AuthenticatedRequest,
  ): Promise<EventStatsResponseDto> {
    return req
      ? this.eventsService.getStats(query.windowHours, req.auth)
      : this.eventsService.getStats(query.windowHours);
  }

  @Public()
  @Sse('stream')
  @ApiOperation({
    summary: 'Luồng sự kiện thời gian thực Server-Sent Events (US-06)',
    description:
      'Dashboard tự cập nhật khi có sự kiện mới không cần F5. Nhận token qua query ?token=',
  })
  @ApiResponse({ status: 200, description: 'Luồng SSE' })
  @ApiResponse({ status: 401, description: 'Token không hợp lệ hoặc thiếu' })
  streamEvents(@Query('token') token?: string): Promise<Observable<MessageEvent>> {
    return this.eventsService.streamEvents(token);
  }

  @Post('sos')
  @UseGuards(RolesGuard)
  @Roles('VIEWER', 'CAREGIVER', 'ADMIN')
  @ApiOperation({
    summary: 'Gửi yêu cầu trợ giúp khẩn cấp (SOS) từ Viewer tới Caregiver trong hộ',
    description:
      'Tạo sự kiện mức P1 trạng thái ESCALATED, ghi nhận người gửi và đẩy thông báo real-time (SSE + Telegram) về cho Caregiver/Admin cùng hộ.',
  })
  @ApiBody({ type: SosHelpDto })
  @ApiResponse({ status: 201, type: EventSummaryDto })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 403, description: 'Không có quyền thực hiện' })
  async triggerSos(
    @Body() dto: SosHelpDto,
    @Req() req: AuthenticatedRequest,
  ): Promise<EventSummaryDto> {
    const actorUserId = req.auth?.sub ?? '';
    return await this.eventsService.triggerSos(actorUserId, dto);
  }

  @Get(':eventId')
  @ApiOperation({
    summary: 'Chi tiết sự kiện kèm media, kết quả AI và lịch sử trạng thái (US-21)',
  })
  @ApiParam({ name: 'eventId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, type: EventDetailDto })
  @ApiResponse({ status: 404, description: 'Không tìm thấy sự kiện' })
  async getEvent(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req?: AuthenticatedRequest,
  ): Promise<EventDetailDto> {
    return req
      ? this.eventsService.getEvent(eventId, req.auth)
      : this.eventsService.getEvent(eventId);
  }

  @Get(':eventId/notifications')
  @ApiOperation({ summary: 'Trạng thái thông báo của sự kiện' })
  @ApiParam({ name: 'eventId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Danh sách thông báo' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy sự kiện' })
  listEventNotifications(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    if (!req.auth) throw new UnauthorizedException();
    return this.eventsService.listEventNotifications(eventId, req.auth);
  }

  @Post(':eventId/confirm')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'CAREGIVER', 'VIEWER')
  @ApiOperation({
    summary: 'Xác nhận sự kiện ("Tôi ổn" / "Cần giúp đỡ") - FR-ESC-03/04 (US-13)',
    description:
      'ADMIN, CAREGIVER và VIEWER trong hộ có quyền xác nhận. Nhận response IM_OK hoặc NEED_HELP.',
  })
  @ApiParam({ name: 'eventId', type: 'string', format: 'uuid' })
  @ApiBody({ type: ConfirmEventDto })
  @ApiResponse({ status: 200, type: ConfirmationResponseDto })
  @ApiResponse({ status: 400, description: 'Dữ liệu không hợp lệ' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 403, description: 'Không có quyền thực hiện' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy sự kiện' })
  @ApiResponse({ status: 409, description: 'Xung đột trạng thái hoặc đã được xác nhận trước' })
  async confirmEvent(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() dto: ConfirmEventDto,
    @Req() req: AuthenticatedRequest,
  ): Promise<ConfirmationResponseDto> {
    const actorUserId = req.auth?.sub ?? '';
    return await this.eventsService.confirmEvent(eventId, actorUserId, dto);
  }

  @Post(':eventId/close')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles('ADMIN', 'CAREGIVER', 'VIEWER')
  @ApiOperation({
    summary: 'Đóng sự kiện khẩn cấp sau khi tiếp nhận xử lý - FR-ESC-04/09 (US-13)',
    description: 'ADMIN, CAREGIVER và VIEWER trong hộ có quyền đóng sự kiện khẩn cấp.',
  })
  @ApiParam({ name: 'eventId', type: 'string', format: 'uuid' })
  @ApiBody({ type: CloseEventDto })
  @ApiResponse({ status: 200, type: ConfirmationResponseDto })
  @ApiResponse({ status: 400, description: 'Dữ liệu không hợp lệ' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 403, description: 'Không có quyền thực hiện' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy sự kiện' })
  @ApiResponse({
    status: 409,
    description: 'Sự kiện không ở trạng thái ESCALATED hoặc đã được đóng trước',
  })
  async closeEvent(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() dto: CloseEventDto,
    @Req() req: AuthenticatedRequest,
  ): Promise<ConfirmationResponseDto> {
    const actorUserId = req.auth?.sub ?? '';
    return await this.eventsService.closeEvent(eventId, actorUserId, dto);
  }
}
