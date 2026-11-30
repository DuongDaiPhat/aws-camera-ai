'use client';
import { useEffect, useState } from 'react';
import { ExternalLink, RefreshCw, X } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import type { TelegramLinkPayload } from '@/lib/household-client';
import styles from './telegram-qr.module.css';

interface TelegramQrPanelProps {
  title: string;
  hint: string;
  payload: TelegramLinkPayload;
  commandPrefix: 'join_' | 'grp_';
  busy?: boolean;
  onRefresh?: () => void;
  onClose?: () => void;
}

function formatRemaining(ms: number): string {
  if (ms <= 0) return 'Đã hết hạn';
  const totalSec = Math.ceil(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function TelegramQrPanel({
  title,
  hint,
  payload,
  commandPrefix,
  busy = false,
  onRefresh,
  onClose,
}: TelegramQrPanelProps) {
  const [remainingMs, setRemainingMs] = useState(() =>
    Math.max(0, Date.parse(payload.expiresAt) - Date.now()),
  );

  useEffect(() => {
    const update = () => setRemainingMs(Math.max(0, Date.parse(payload.expiresAt) - Date.now()));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [payload.expiresAt]);

  const expired = remainingMs <= 0;
  const command = `/start ${commandPrefix}${payload.linkToken}`;

  return (
    <div className={styles.qrPanel} role="region" aria-label={title}>
      <div className={styles.qrHeader}>
        <strong>{title}</strong>
        <span className={`${styles.countdown} ${expired ? styles.expired : ''}`}>
          {expired ? 'Đã hết hạn' : `Còn ${formatRemaining(remainingMs)}`}
        </span>
      </div>
      <p className={styles.hint}>{hint}</p>
      {payload.deepLink && !expired && (
        <div className={styles.qrBox}>
          <QRCodeSVG value={payload.deepLink} size={184} level="M" includeMargin />
        </div>
      )}
      <div className={styles.qrActions}>
        {payload.deepLink && !expired && (
          <a className={styles.openLink} href={payload.deepLink} target="_blank" rel="noreferrer">
            <ExternalLink size={14} /> Mở Telegram ngay
          </a>
        )}
        {onRefresh && (
          <button type="button" disabled={busy} onClick={onRefresh}>
            <RefreshCw size={14} /> Tạo mã mới
          </button>
        )}
        {onClose && (
          <button type="button" disabled={busy} onClick={onClose}>
            <X size={14} /> Đóng
          </button>
        )}
      </div>
      {!expired && (
        <details className={styles.fallback} open={!payload.deepLink}>
          <summary>Hoặc nhập lệnh thủ công trong Telegram</summary>
          <code>{command}</code>
        </details>
      )}
    </div>
  );
}
