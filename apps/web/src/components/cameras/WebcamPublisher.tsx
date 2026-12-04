'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useWebcamSession, webcamCaptureIssue } from './source/webcam-session-manager';
import styles from './styles/camera-source-form.module.css';

interface WebcamPublisherProps {
  cameraId: string;
  slug: string;
  isAdmin: boolean;
  onSourceUpdated?: () => void;
}

function WebcamDevicePicker({
  devices,
  value,
  disabled,
  onChange,
}: {
  devices: MediaDeviceInfo[];
  value: string;
  disabled: boolean;
  onChange: (choice: string) => void;
}) {
  const inputId = useId();
  return (
    <div className={styles.formGroup}>
      <label className={styles.formLabel} htmlFor={inputId}>
        Chọn thiết bị Webcam
      </label>
      <select
        id={inputId}
        className={styles.formSelect}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">Mặc định trình duyệt</option>
        <option value="user">Camera trước</option>
        <option value="environment">Camera sau</option>
        {devices.map((device, index) => (
          <option key={device.deviceId} value={`device:${device.deviceId}`}>
            {device.label || `Camera ${index + 1}`}
          </option>
        ))}
      </select>
    </div>
  );
}

function WebcamNotice() {
  return (
    <div className={styles.webcamNotice}>
      <span>⚠️</span>
      <span>
        <strong>Lưu ý:</strong> Luồng phát webcam trực tiếp từ trình duyệt sử dụng giao thức WebRTC
        (WHIP). Giữ trình duyệt mở khi phát trên điện thoại. Nếu điện thoại tạm ngắt camera khi
        chuyển ứng dụng, hệ thống sẽ thử nối lại khi bạn quay về.
      </span>
    </div>
  );
}

export function WebcamPublisher({ cameraId, isAdmin, onSourceUpdated }: WebcamPublisherProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [captureIssue, setCaptureIssue] = useState<string | null>(null);
  const {
    stream,
    deviceId,
    facingMode,
    isPreviewing,
    isPublishing,
    isStarting,
    error,
    startPreview,
    startPublish,
    stop,
    setDeviceId,
    setFacingMode,
  } = useWebcamSession(cameraId);

  useEffect(() => {
    setCaptureIssue(webcamCaptureIssue());
  }, []);

  useEffect(() => {
    if (webcamCaptureIssue() || !navigator.mediaDevices?.enumerateDevices) return;
    let current = true;
    async function loadDevices() {
      try {
        const allDevices = await navigator.mediaDevices.enumerateDevices();
        if (current) {
          setDevices(
            allDevices.filter((device) => device.kind === 'videoinput' && device.deviceId),
          );
        }
      } catch {
        // bỏ qua nếu chưa được cấp quyền
      }
    }
    void loadDevices();
    return () => {
      current = false;
    };
  }, [isPreviewing]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.srcObject = stream;
    }
  }, [stream]);

  const handleStartPreview = async () => {
    try {
      await startPreview(deviceId);
    } catch {
      // error is recorded in session
    }
  };

  const handleStartPublish = async () => {
    if (!isAdmin || isStarting) return;
    try {
      await startPublish(onSourceUpdated);
    } catch {
      // error is recorded in session
    }
  };

  return (
    <div className={styles.formSection}>
      <WebcamNotice />

      {(captureIssue || error) && (
        <div className={styles.errorAlert} role="alert">
          {captureIssue || error}
        </div>
      )}

      <WebcamDevicePicker
        devices={devices}
        value={facingMode ?? (deviceId ? `device:${deviceId}` : '')}
        disabled={Boolean(captureIssue) || isPreviewing || isPublishing}
        onChange={(choice) => {
          if (choice === 'user' || choice === 'environment') setFacingMode(choice);
          else setDeviceId(choice.replace(/^device:/, ''));
        }}
      />

      <div className={styles.webcamBox}>
        <video ref={videoRef} className={styles.videoPreview} autoPlay playsInline muted />

        <div className={styles.actionsRow}>
          {!isPreviewing && !isPublishing ? (
            <button
              type="button"
              className={styles.submitBtn}
              disabled={Boolean(captureIssue)}
              onClick={() => void handleStartPreview()}
            >
              Bật xem trước Webcam
            </button>
          ) : (
            <button type="button" className={styles.stopBtn} onClick={() => void stop()}>
              {isPublishing ? 'Dừng phát webcam' : 'Tắt xem trước'}
            </button>
          )}

          {isAdmin && isPreviewing && !isPublishing && (
            <button
              type="button"
              className={styles.submitBtn}
              disabled={isStarting}
              onClick={() => void handleStartPublish()}
            >
              {isStarting ? 'Đang kết nối...' : 'Bắt đầu truyền phát WHIP'}
            </button>
          )}

          {isPublishing && (
            <span style={{ fontSize: '13px', color: '#059669', fontWeight: 600 }}>
              ● Đang truyền phát trực tiếp lên MediaMTX
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
