'use client';

import React, { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Camera } from '@/types';
import { CameraGridTile } from './CameraGridTile';
import styles from './styles/camera-grid.module.css';

type GridLayout = 'auto' | '1' | '2' | '3';

interface GridToolbarProps {
  onlineCount: number;
  totalCount: number;
  layout: GridLayout;
  isViewer: boolean;
  showOsd: boolean;
  showDetections: boolean;
  focusedId: string | null;
  onResetFocus: () => void;
  onLayoutChange: (layout: GridLayout) => void;
  onToggleOsd: () => void;
  onToggleDetections: () => void;
  onSwitchToList?: () => void;
  actions?: ReactNode;
}

function GridToolbar({
  onlineCount,
  totalCount,
  layout,
  isViewer,
  showOsd,
  showDetections,
  focusedId,
  onResetFocus,
  onLayoutChange,
  onToggleOsd,
  onToggleDetections,
  onSwitchToList,
  actions,
}: GridToolbarProps) {
  return (
    <div className={styles.gridToolbar} role="group" aria-label="Điều khiển lưới camera">
      <div className={styles.toolbarLeft}>
        {!isViewer && (
          <span className={styles.wallTitle}>
            <span className={styles.wallLiveDot} />
            Tường giám sát toàn bộ Camera
          </span>
        )}
        <span className={styles.cameraCountBadge}>
          {onlineCount}/{totalCount} Camera đang online
        </span>
      </div>

      <div className={styles.toolbarRight}>
        {focusedId && (
          <button
            type="button"
            className={styles.actionBtn}
            onClick={onResetFocus}
            title="Hiện lại toàn bộ camera"
          >
            Hiện tất cả ({totalCount})
          </button>
        )}

        <div className={styles.segmentedGroup}>
          <button
            type="button"
            className={`${styles.segBtn} ${layout === (isViewer ? '1' : 'auto') ? styles.segBtnActive : ''}`}
            onClick={() => onLayoutChange(isViewer ? '1' : 'auto')}
            aria-pressed={layout === (isViewer ? '1' : 'auto')}
          >
            {isViewer ? '1 camera' : 'Tự động'}
          </button>
          <button
            type="button"
            className={`${styles.segBtn} ${layout === '2' ? styles.segBtnActive : ''}`}
            onClick={() => onLayoutChange('2')}
            aria-pressed={layout === '2'}
            title="Lưới 2 cột (2x2)"
          >
            Lưới 2x2
          </button>
          <button
            type="button"
            className={`${styles.segBtn} ${layout === '3' ? styles.segBtnActive : ''}`}
            onClick={() => onLayoutChange('3')}
            aria-pressed={layout === '3'}
            title="Lưới 3 cột (3x2)"
          >
            Lưới 3x2
          </button>
        </div>

        <button
          type="button"
          className={`${styles.actionBtn} ${showOsd ? styles.actionBtnActive : ''}`}
          onClick={onToggleOsd}
          title="Bật/Tắt hiển thị thông số camera trên màn hình"
        >
          OSD: {showOsd ? 'BẬT' : 'TẮT'}
        </button>

        <button
          type="button"
          className={`${styles.actionBtn} ${showDetections ? styles.actionBtnActive : ''}`}
          onClick={onToggleDetections}
          title="Bật/Tắt khung nhận diện người AI"
        >
          AI Box: {showDetections ? 'BẬT' : 'TẮT'}
        </button>

        {onSwitchToList && (
          <button
            type="button"
            className={styles.actionBtn}
            onClick={onSwitchToList}
            title={isViewer ? 'Xem danh sách camera' : 'Chuyển sang chế độ danh sách & cấu hình'}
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
        )}
        {actions}
      </div>
    </div>
  );
}

interface CameraGridViewProps {
  cameras: Camera[];
  selectedCameraId?: string | null;
  isAdmin?: boolean;
  isViewer?: boolean;
  toolbarActions?: ReactNode;
  onSelectCamera: (cameraId: string) => void;
  onSwitchToList: (cameraId?: string) => void;
  onToggleState: (cameraId: string, isEnabled: boolean) => void;
}

export function CameraGridView({
  cameras,
  selectedCameraId,
  isAdmin = false,
  isViewer = false,
  toolbarActions,
  onSelectCamera,
  onSwitchToList,
  onToggleState,
}: CameraGridViewProps) {
  const [layout, setLayout] = useState<GridLayout>(isViewer ? '2' : 'auto');
  const [page, setPage] = useState(0);
  const [showOsd, setShowOsd] = useState(true);
  const [showDetections, setShowDetections] = useState(true);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [currentTimeString, setCurrentTimeString] = useState('');

  useEffect(() => {
    const updateTime = () => {
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const d = pad(now.getDate());
      const m = pad(now.getMonth() + 1);
      const y = now.getFullYear();
      const h = pad(now.getHours());
      const min = pad(now.getMinutes());
      const s = pad(now.getSeconds());
      setCurrentTimeString(`${d}-${m}-${y} ${h}:${min}:${s}`);
    };

    updateTime();
    const timer = setInterval(updateTime, 1000);
    return () => clearInterval(timer);
  }, []);

  const onlineCount = useMemo(
    () => cameras.filter((c) => c.isEnabled && c.runtimeStatus === 'ONLINE').length,
    [cameras],
  );

  const pageSize = layout === '1' ? 1 : layout === '3' ? 6 : 4;
  const totalPages = Math.max(1, Math.ceil(cameras.length / pageSize));
  const currentPage = Math.min(page, totalPages - 1);
  const focusedCamera = cameras.find((camera) => camera.id === focusedId);
  const displayedCameras = focusedCamera
    ? [focusedCamera]
    : isViewer
      ? cameras.slice(currentPage * pageSize, (currentPage + 1) * pageSize)
      : cameras;
  const columns =
    displayedCameras.length <= 1
      ? 1
      : layout === '3' || (!isViewer && layout === 'auto' && cameras.length > 4)
        ? 3
        : 2;
  const gridClass =
    columns === 1 ? styles.gridColsAuto : columns === 2 ? styles.gridCols2 : styles.gridCols3;

  return (
    <div className={styles.gridContainer} data-viewer={isViewer}>
      <GridToolbar
        onlineCount={onlineCount}
        totalCount={cameras.length}
        layout={layout}
        isViewer={isViewer}
        showOsd={showOsd}
        showDetections={showDetections}
        focusedId={focusedCamera?.id ?? null}
        onResetFocus={() => setFocusedId(null)}
        onLayoutChange={(nextLayout) => {
          setLayout(nextLayout);
          setPage(0);
          setFocusedId(null);
        }}
        onToggleOsd={() => setShowOsd((prev) => !prev)}
        onToggleDetections={() => setShowDetections((prev) => !prev)}
        onSwitchToList={() => onSwitchToList(selectedCameraId ?? undefined)}
        actions={toolbarActions}
      />

      {displayedCameras.length === 0 ? (
        <div className={styles.emptyState}>
          <span className={styles.emptyStateTitle}>
            {isViewer ? 'Chưa có camera được chia sẻ' : 'Chưa có camera nào trong hệ thống'}
          </span>
          {!isViewer && (
            <>
              <p style={{ margin: 0, fontSize: '13px' }}>
                Vui lòng chuyển sang chế độ danh sách để thêm hoặc cấu hình camera.
              </p>
              <button
                type="button"
                className={styles.actionBtn}
                onClick={() => onSwitchToList()}
                style={{ marginTop: '10px' }}
              >
                Quay lại danh sách
              </button>
            </>
          )}
        </div>
      ) : (
        <div
          className={`${styles.matrixGrid} ${gridClass}`}
          data-camera-rows={Math.ceil(displayedCameras.length / columns)}
        >
          {displayedCameras.map((cam) => (
            <CameraGridTile
              key={cam.id}
              camera={cam}
              isAdmin={isAdmin}
              showOsd={showOsd}
              showDetections={showDetections}
              isFocused={focusedId === cam.id}
              currentTimeString={currentTimeString}
              onSelect={() => onSelectCamera(cam.id)}
              onSwitchToList={() => onSwitchToList(cam.id)}
              onToggleState={(id, isEnabled) => onToggleState(id, isEnabled)}
              onToggleFocus={() => setFocusedId(focusedId === cam.id ? null : cam.id)}
            />
          ))}
        </div>
      )}
      {isViewer && !focusedCamera && totalPages > 1 && (
        <nav className={styles.gridPagination} aria-label="Phân trang camera">
          <button
            type="button"
            className={styles.actionBtn}
            disabled={currentPage === 0}
            onClick={() => setPage(currentPage - 1)}
          >
            Trang trước
          </button>
          <span role="status">
            {currentPage + 1} / {totalPages}
          </span>
          <button
            type="button"
            className={styles.actionBtn}
            disabled={currentPage >= totalPages - 1}
            onClick={() => setPage(currentPage + 1)}
          >
            Trang sau
          </button>
        </nav>
      )}
    </div>
  );
}
