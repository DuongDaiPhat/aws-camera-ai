'use client';

import { useMemo, useState } from 'react';
import type { Camera, CurrentUser } from '@/types';
import { useCameras } from '@/hooks/useCameras';
import { CameraList } from './CameraList';
import { CameraSourceForm } from './CameraSourceForm';
import { CameraPreview } from './CameraPreview';
import { CameraSettingsPanel } from './CameraSettingsPanel';
import { CameraGridView } from './CameraGridView';
import { stopWebcamSession } from './source/webcam-session-manager';
import { AddCameraButton } from '@/components/household/AddCameraButton';
import styles from './styles/camera-view.module.css';

interface CameraViewProps {
  user: CurrentUser | null;
}

function CameraSummaryBanner({
  total,
  active,
  online,
  errors,
}: {
  total: number;
  active: number;
  online: number;
  errors: number;
}) {
  return (
    <div className={styles.summaryBanner}>
      <div className={styles.summaryCard}>
        <span className={styles.summaryLabel}>Tổng số camera</span>
        <span className={styles.summaryValue}>{total}</span>
      </div>
      <div className={styles.summaryCard}>
        <span className={styles.summaryLabel}>Đã bật</span>
        <span className={styles.summaryValue}>{active}</span>
      </div>
      <div className={styles.summaryCard}>
        <span className={styles.summaryLabel}>Đang trực tuyến</span>
        <span className={`${styles.summaryValue} ${styles.summaryValueOnline}`}>{online}</span>
      </div>
      <div className={styles.summaryCard}>
        <span className={styles.summaryLabel}>Lỗi kết nối</span>
        <span className={`${styles.summaryValue} ${errors > 0 ? styles.summaryValueErrors : ''}`}>
          {errors}
        </span>
      </div>
    </div>
  );
}

function CameraDetailPanel({
  camera,
  isAdmin,
  isViewer,
  isToggling,
  onToggleState,
  onRefreshCameras,
}: {
  camera: Camera | null;
  isAdmin: boolean;
  isViewer: boolean;
  isToggling: boolean;
  onToggleState: (id: string, isEnabled: boolean) => void;
  onRefreshCameras?: () => void;
}) {
  const [activeTab, setActiveTab] = useState<'preview' | 'source' | 'frigate'>('preview');
  const currentTab = isViewer ? 'preview' : activeTab;

  if (!camera) {
    return (
      <div className={styles.detailColumn}>
        <div className={styles.emptyState}>
          <span>Vui lòng chọn một camera để xem trực tiếp.</span>
        </div>
      </div>
    );
  }

  const resolution =
    camera.detectWidth && camera.detectHeight
      ? `${camera.detectWidth}x${camera.detectHeight}`
      : '1280x720';

  return (
    <div className={styles.detailColumn}>
      <div className={styles.detailHeader}>
        <div className={styles.titles}>
          <h2 className={styles.detailTitle}>{camera.name}</h2>
          {!isViewer && (
            <span className={styles.subtitle}>
              Độ phân giải: {resolution} · {camera.fps} FPS · Nguồn: {camera.sourceType}
            </span>
          )}
        </div>

        {isAdmin && (
          <button
            type="button"
            className={camera.isEnabled ? styles.refreshBtn : styles.addBtn}
            disabled={isToggling}
            onClick={() => onToggleState(camera.id, !camera.isEnabled)}
          >
            {isToggling && <span className={styles.spinner} style={{ marginRight: '6px' }} />}
            {camera.isEnabled ? 'Tắt camera' : 'Bật camera'}
          </button>
        )}
      </div>

      {!isViewer && (
        <div className={styles.tabControls}>
          <button
            type="button"
            className={`${styles.tabBtn} ${currentTab === 'preview' ? styles.tabBtnActive : ''}`}
            onClick={() => setActiveTab('preview')}
          >
            Xem trực tiếp và chẩn đoán
          </button>
          <button
            type="button"
            className={`${styles.tabBtn} ${currentTab === 'source' ? styles.tabBtnActive : ''}`}
            onClick={() => setActiveTab('source')}
          >
            Cấu hình nguồn phát ({camera.sourceType})
          </button>
          <button
            type="button"
            className={`${styles.tabBtn} ${currentTab === 'frigate' ? styles.tabBtnActive : ''}`}
            onClick={() => setActiveTab('frigate')}
          >
            Cài đặt Frigate & Đồng bộ
          </button>
        </div>
      )}

      <div className={styles.previewPane} hidden={currentTab !== 'preview'}>
        <CameraPreview camera={camera} fitHeight={isViewer} />
      </div>

      {!isViewer && (
        <>
          <div style={{ display: currentTab === 'source' ? 'block' : 'none' }}>
            <CameraSourceForm
              cameraId={camera.id}
              slug={camera.slug}
              initialSourceType={camera.sourceType}
              initialRtspUrl={camera.rtspUrl}
              initialVideoFileName={
                camera.sourceType === 'VIDEO_FILE' ? camera.source.displayName : null
              }
              isAdmin={isAdmin}
              onSourceUpdated={onRefreshCameras}
            />
          </div>

          <div style={{ display: currentTab === 'frigate' ? 'block' : 'none' }}>
            <CameraSettingsPanel
              key={camera.id}
              camera={camera}
              isAdmin={isAdmin}
              onSynced={onRefreshCameras}
            />
          </div>
        </>
      )}
    </div>
  );
}

export function CameraView({ user }: CameraViewProps) {
  const isAdmin = user?.role === 'ADMIN' || user?.role === 'CAREGIVER';
  const isViewer = user?.role === 'VIEWER';
  const {
    cameras,
    selectedCameraId,
    selectedCamera,
    isLoading,
    error,
    toggleLoadingMap,
    loadCameras,
    selectCamera,
    toggleCamera,
  } = useCameras(undefined, { userId: user?.id });

  const [viewMode, setViewMode] = useState<'list' | 'grid'>(() => (isViewer ? 'grid' : 'list'));

  const handleSetViewMode = (mode: 'list' | 'grid') => {
    setViewMode(mode);
    if (typeof window !== 'undefined') {
      localStorage.setItem('camerai_view_mode', mode);
    }
    void loadCameras();
  };

  const stats = useMemo(() => {
    const total = cameras.length;
    const active = cameras.filter((c) => c.isEnabled).length;
    const online = cameras.filter((c) => c.runtimeStatus === 'ONLINE').length;
    const errors = cameras.filter(
      (c) => c.runtimeStatus === 'FAILED' || c.syncStatus === 'FAILED',
    ).length;
    return { total, active, online, errors };
  }, [cameras]);

  const handleToggleState = async (id: string, isEnabled: boolean) => {
    if (!isAdmin) return;
    if (!isEnabled) {
      void stopWebcamSession(id);
    }
    await toggleCamera(id, isEnabled);
  };

  const viewerGrid = isViewer && viewMode === 'grid';
  const refreshButton = (
    <button
      type="button"
      className={styles.refreshBtn}
      onClick={() => void loadCameras()}
      title="Làm mới trạng thái"
      disabled={isLoading}
    >
      {isLoading ? (
        <span className={styles.spinner} />
      ) : (
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
        >
          <path d="M23 4v6h-6" />
          <path d="M1 20v-6h6" />
          <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
        </svg>
      )}
      Làm mới
    </button>
  );

  return (
    <section
      className={styles.container}
      data-viewer={isViewer}
      aria-label={isViewer ? 'Camera trực tiếp' : undefined}
    >
      {!viewerGrid && (
        <div className={styles.header}>
          {!isViewer && (
            <div className={styles.titles}>
              <h2 className={styles.title}>Quản lý Camera &amp; Nguồn phát</h2>
              <p className={styles.subtitle}>
                Theo dõi trạng thái, xem trực tiếp và quản lý nguồn hình ảnh từ camera, webcam hoặc
                video.
              </p>
            </div>
          )}

          <div className={styles.headerActions}>
            {isAdmin && (
              <AddCameraButton
                onCreated={(id) => {
                  void loadCameras();
                  selectCamera(id);
                }}
              />
            )}
            {/* Nút toggle chuyển qua lại giữa Danh sách và Lưới toàn bộ cam */}
            <div className={styles.viewModeGroup} role="group" aria-label="Chế độ xem camera">
              <button
                type="button"
                className={`${styles.viewModeBtn} ${viewMode === 'list' ? styles.viewModeBtnActive : ''}`}
                aria-pressed={viewMode === 'list'}
                onClick={() => handleSetViewMode('list')}
                title={isViewer ? 'Xem danh sách camera' : 'Chế độ xem danh sách & cấu hình'}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <line x1="8" y1="6" x2="21" y2="6" />
                  <line x1="8" y1="12" x2="21" y2="12" />
                  <line x1="8" y1="18" x2="21" y2="18" />
                  <line x1="3" y1="6" x2="3.01" y2="6" />
                  <line x1="3" y1="12" x2="3.01" y2="12" />
                  <line x1="3" y1="18" x2="3.01" y2="18" />
                </svg>
                Dạng danh sách
              </button>
              <button
                type="button"
                className={`${styles.viewModeBtn} ${viewMode === 'grid' ? styles.viewModeBtnActive : ''}`}
                aria-pressed={viewMode === 'grid'}
                onClick={() => handleSetViewMode('grid')}
                title={isViewer ? 'Xem lưới camera' : 'Chế độ lưới hiển thị toàn bộ camera'}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <rect x="3" y="3" width="7" height="7" />
                  <rect x="14" y="3" width="7" height="7" />
                  <rect x="14" y="14" width="7" height="7" />
                  <rect x="3" y="14" width="7" height="7" />
                </svg>
                {isViewer ? 'Dạng lưới' : 'Lưới toàn bộ cam'}
              </button>
            </div>

            {refreshButton}
          </div>
        </div>
      )}

      {error && (
        <div className={styles.errorBanner}>
          <span>{error}</span>
          <button type="button" className={styles.refreshBtn} onClick={() => void loadCameras()}>
            Thử lại
          </button>
        </div>
      )}

      {!isViewer && (
        <CameraSummaryBanner
          total={stats.total}
          active={stats.active}
          online={stats.online}
          errors={stats.errors}
        />
      )}

      {viewMode === 'grid' ? (
        <CameraGridView
          cameras={cameras}
          selectedCameraId={selectedCameraId}
          isAdmin={isAdmin}
          isViewer={isViewer}
          toolbarActions={viewerGrid ? refreshButton : undefined}
          onSelectCamera={selectCamera}
          onSwitchToList={(id) => {
            if (id) selectCamera(id);
            handleSetViewMode('list');
          }}
          onToggleState={(id, isEnabled) => void handleToggleState(id, isEnabled)}
        />
      ) : (
        <div className={styles.contentGrid}>
          <CameraList
            cameras={cameras}
            selectedId={selectedCameraId}
            isAdmin={isAdmin}
            toggleLoadingMap={toggleLoadingMap}
            onSelectCamera={selectCamera}
            onToggleState={(id, isEnabled) => void handleToggleState(id, isEnabled)}
          />

          <CameraDetailPanel
            camera={selectedCamera}
            isAdmin={isAdmin}
            isViewer={isViewer}
            isToggling={Boolean(selectedCamera && toggleLoadingMap[selectedCamera.id])}
            onToggleState={(id, isEnabled) => void handleToggleState(id, isEnabled)}
            onRefreshCameras={() => void loadCameras()}
          />
        </div>
      )}
    </section>
  );
}
