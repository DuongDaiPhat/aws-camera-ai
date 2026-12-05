import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  MessageEvent,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Sse,
  UnauthorizedException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Observable } from 'rxjs';
import {
  ApiBearerAuth,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { AuthenticatedRequest } from '../auth/jwt-auth.guard';
import { Public } from '../auth/public.decorator';
import { CheckResourceAccess, SkipResourceAccess } from '../auth/resource-access.guard';
import { isSystemAdmin } from '../auth/system-admin';
import type { UserRole } from '../auth/auth.types';
import { CamerasService } from './cameras.service';
import { ListCamerasQueryDto } from './dto/list-cameras-query.dto';
import { UpdateCameraDto } from './dto/update-camera.dto';
import { UpdateCameraStateDto } from './dto/update-camera-state.dto';
import { UpdateCameraSourceDto } from './dto/update-camera-source.dto';
import { TestRtspSourceDto } from './dto/test-rtsp-source.dto';
import type { RtspConnectionTestResult } from '../camera-sources/rtsp-source-tester.service';
import type {
  CameraDebugStream,
  CameraDto,
  CameraRuntimeStatusResponse,
  CameraSourceDetail,
  UploadedVideoFile,
} from './cameras.types';
import type { BrowserSessionResult } from '../camera-sources/media-mtx.service';
import type { CameraPreviewV1 } from '../contracts/vertical-slice.ports';

@ApiTags('cameras')
@ApiBearerAuth('bearer')
@CheckResourceAccess('cameraId')
@Controller('cameras')
export class CamerasController {
  constructor(private readonly camerasService: CamerasService) {}

  @Get()
  @ApiOperation({
    summary: 'Danh sách camera',
    description: 'Lấy danh sách camera kèm thông tin nguồn phát và trạng thái đồng bộ Frigate.',
  })
  @ApiResponse({ status: 200, description: 'Danh sách camera' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  async listCameras(
    @Query() query: ListCamerasQueryDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<{ data: CameraDto[] }> {
    const actor = request.auth;
    if (!actor) throw new UnauthorizedException();
    return await this.camerasService.listCameras(
      query,
      actor.role,
      isSystemAdmin(actor) ? undefined : actor.sub,
    );
  }

  @Get(':cameraId')
  @ApiOperation({ summary: 'Chi tiết camera' })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Thông tin chi tiết camera' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async getCamera(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<CameraDto> {
    const role = this.extractRole(request);
    return await this.camerasService.getCamera(cameraId, role);
  }

  @Patch(':cameraId')
  @ApiOperation({ summary: 'Cập nhật thông tin camera (ADMIN hoặc CAREGIVER)' })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Cập nhật thành công' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 403, description: 'Không có quyền (yêu cầu ADMIN hoặc CAREGIVER)' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async updateCamera(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Body() dto: UpdateCameraDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<CameraDto> {
    const role = this.extractRole(request);
    return await this.camerasService.updateCamera(cameraId, dto, role);
  }

  @Delete(':cameraId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Xóa camera (ADMIN hoặc CAREGIVER)' })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 204, description: 'Đã xóa camera thành công' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 403, description: 'Không có quyền (yêu cầu ADMIN hoặc CAREGIVER)' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async deleteCamera(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<void> {
    const role = this.extractRole(request);
    await this.camerasService.deleteCamera(cameraId, role);
  }

  @Get(':cameraId/snapshot')
  @ApiOperation({
    summary: 'Ảnh preview hiện tại của camera (US-12)',
    description: 'Dùng làm nền để admin vẽ vùng giám sát (Zones).',
  })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Presigned URL ảnh snapshot preview' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async getCameraSnapshot(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
  ): Promise<CameraPreviewV1> {
    return await this.camerasService.getPreview(cameraId);
  }

  @Put(':cameraId/state')
  @ApiOperation({
    summary: 'Bật hoặc tắt camera (desired state, ADMIN hoặc CAREGIVER)',
    description: 'Chuyển đổi trạng thái isEnabled và đồng bộ runtime status.',
  })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Trạng thái camera sau khi cập nhật' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 403, description: 'Không có quyền (yêu cầu ADMIN hoặc CAREGIVER)' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async updateCameraState(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Body() dto: UpdateCameraStateDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<CameraDto> {
    const role = this.extractRole(request);
    return await this.camerasService.updateCameraState(cameraId, dto.isEnabled, role);
  }

  @Get(':cameraId/runtime-status')
  @ApiOperation({ summary: 'Lấy trạng thái runtime thực tế của camera' })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Trạng thái runtime thực tế' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async getCameraRuntimeStatus(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
  ): Promise<CameraRuntimeStatusResponse> {
    return await this.camerasService.getCameraRuntimeStatus(cameraId);
  }

  @Get(':cameraId/source')
  @ApiOperation({ summary: 'Chi tiết nguồn phát của camera' })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Chi tiết nguồn phát' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async getCameraSource(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<CameraSourceDetail> {
    const role = this.extractRole(request);
    return await this.camerasService.getCameraSource(cameraId, role);
  }

  @Put(':cameraId/source')
  @ApiOperation({ summary: 'Cập nhật cấu hình nguồn phát camera (ADMIN hoặc CAREGIVER)' })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Nguồn phát sau khi cập nhật' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 403, description: 'Không có quyền (yêu cầu ADMIN hoặc CAREGIVER)' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async updateCameraSource(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Body() dto: UpdateCameraSourceDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<CameraSourceDetail> {
    const role = this.extractRole(request);
    return await this.camerasService.updateCameraSource(cameraId, dto, role);
  }

  @Post(':cameraId/source/test')
  @ApiOperation({ summary: 'Kiểm tra kết nối RTSP mà không lưu cấu hình (ADMIN hoặc CAREGIVER)' })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Kết quả kiểm tra kết nối RTSP' })
  @ApiResponse({ status: 400, description: 'URL RTSP không hợp lệ hoặc không thể kết nối' })
  @ApiResponse({ status: 403, description: 'Không có quyền (yêu cầu ADMIN hoặc CAREGIVER)' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async testRtspConnection(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Body() dto: TestRtspSourceDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<RtspConnectionTestResult> {
    const role = this.extractRole(request);
    return await this.camerasService.testRtspConnection(cameraId, dto, role);
  }

  @Post(':cameraId/source/video')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 524288000 } }))
  @ApiOperation({ summary: 'Upload file video nguồn phát cho camera (ADMIN hoặc CAREGIVER)' })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiConsumes('multipart/form-data')
  @ApiResponse({ status: 200, description: 'Nguồn phát video sau khi upload' })
  @ApiResponse({ status: 400, description: 'File không hợp lệ hoặc quá lớn' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 403, description: 'Không có quyền (yêu cầu ADMIN hoặc CAREGIVER)' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async uploadCameraVideo(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @UploadedFile() file: UploadedVideoFile,
    @Body('loop') loop: string | boolean,
    @Req() request: AuthenticatedRequest,
  ): Promise<CameraSourceDetail> {
    const role = this.extractRole(request);
    const isLoop = loop === 'false' ? false : Boolean(loop ?? true);
    return await this.camerasService.uploadCameraVideo(cameraId, file, isLoop, role);
  }

  @Delete(':cameraId/source/video')
  @HttpCode(204)
  @ApiOperation({ summary: 'Xóa file video nguồn phát của camera (ADMIN hoặc CAREGIVER)' })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 204, description: 'Đã xóa file video thành công' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 403, description: 'Không có quyền (yêu cầu ADMIN hoặc CAREGIVER)' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async deleteCameraVideo(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<void> {
    const role = this.extractRole(request);
    await this.camerasService.deleteCameraVideo(cameraId, role);
  }

  @Post(':cameraId/source/start')
  @ApiOperation({
    summary: 'Bắt đầu phát nguồn camera (video publisher / webcam) (ADMIN hoặc CAREGIVER)',
  })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Nguồn phát đã khởi động' })
  @ApiResponse({ status: 400, description: 'Nguồn chưa được cấu hình' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 403, description: 'Không có quyền (yêu cầu ADMIN hoặc CAREGIVER)' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async startCameraSource(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<CameraSourceDetail> {
    const role = this.extractRole(request);
    return await this.camerasService.startCameraSource(cameraId, role);
  }

  @Post(':cameraId/source/stop')
  @ApiOperation({ summary: 'Dừng phát nguồn camera (ADMIN hoặc CAREGIVER)' })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Nguồn phát đã dừng' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 403, description: 'Không có quyền (yêu cầu ADMIN hoặc CAREGIVER)' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async stopCameraSource(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<CameraSourceDetail> {
    const role = this.extractRole(request);
    return await this.camerasService.stopCameraSource(cameraId, role);
  }

  @Post(':cameraId/source/browser-session')
  @ApiOperation({
    summary: 'Cấp phiên publish WebRTC/WHIP cho webcam trình duyệt (ADMIN hoặc CAREGIVER)',
  })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Thông tin publish WebRTC/WHIP kèm token' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 403, description: 'Không có quyền (yêu cầu ADMIN hoặc CAREGIVER)' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async createBrowserPublishSession(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<BrowserSessionResult> {
    const role = this.extractRole(request);
    return await this.camerasService.createBrowserPublishSession(cameraId, role);
  }

  @Delete(':cameraId/source/browser-session')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Thu hồi phiên publish WebRTC/WHIP cho webcam trình duyệt (ADMIN hoặc CAREGIVER)',
  })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 204, description: 'Đã thu hồi phiên publish thành công' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 403, description: 'Không có quyền (yêu cầu ADMIN hoặc CAREGIVER)' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async revokeBrowserPublishSession(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<void> {
    const role = this.extractRole(request);
    await this.camerasService.revokeBrowserPublishSession(cameraId, role);
  }

  @Get(':cameraId/debug-stream')
  @ApiOperation({
    summary: 'Lấy thông tin luồng debug và dữ liệu detection thực tế',
  })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Thông tin luồng debug và dữ liệu detection' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async getCameraDebugStream(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<CameraDebugStream> {
    if (!request.auth) throw new UnauthorizedException();
    return await this.camerasService.getCameraDebugStream(cameraId, request.auth.sub);
  }

  @Public()
  @SkipResourceAccess()
  @Sse(':cameraId/debug-stream/sse')
  @ApiOperation({
    summary: 'Luồng SSE thông tin debug và dữ liệu detection thời gian thực của camera',
  })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Luồng SSE debug-stream' })
  @ApiResponse({ status: 401, description: 'Token không hợp lệ hoặc thiếu' })
  @ApiResponse({ status: 403, description: 'Không có quyền truy cập camera' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  streamCameraDebug(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Query('token') token?: string,
    @Query('intervalMs') intervalMs?: string,
  ): Promise<Observable<MessageEvent>> {
    const parsedIntervalMs = intervalMs !== undefined ? Number(intervalMs) : undefined;
    return this.camerasService.streamCameraDebug(cameraId, token, parsedIntervalMs);
  }

  @Post(':cameraId/frigate-sync/retry')
  @ApiOperation({
    summary: 'Thử lại đồng bộ cấu hình xuống Frigate (ADMIN hoặc CAREGIVER)',
  })
  @ApiParam({ name: 'cameraId', type: 'string', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Kết quả thử lại đồng bộ' })
  @ApiResponse({ status: 401, description: 'Chưa đăng nhập' })
  @ApiResponse({ status: 403, description: 'Không có quyền (yêu cầu ADMIN hoặc CAREGIVER)' })
  @ApiResponse({ status: 404, description: 'Không tìm thấy camera' })
  async retryFrigateSync(
    @Param('cameraId', ParseUUIDPipe) cameraId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<{
    cameraId: string;
    configVersion: number;
    syncStatus: 'PENDING' | 'SYNCED' | 'FAILED';
  }> {
    const role = this.extractRole(request);
    return await this.camerasService.retryFrigateSync(cameraId, role);
  }

  /** @deprecated Endpoint REST da duoc chuyen sang ZonesController; giu method de tuong thich test/client noi bo. */
  async getCameraZones(cameraId: string): Promise<{
    data: Awaited<ReturnType<CamerasService['getCameraZones']>>;
  }> {
    return { data: await this.camerasService.getCameraZones(cameraId) };
  }

  private extractRole(request: AuthenticatedRequest): UserRole {
    return request.auth?.role ?? 'VIEWER';
  }
}
