'use client';

import { useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { getCurrentUser, logout } from '@/lib/auth-client';
import type { CurrentUser } from '@/types';
import { stopAllWebcamSessions } from '@/components/cameras/source/webcam-session-manager';
import { stopAllCameraReaders } from '@/components/cameras/live/camera-reader';
import { clearCameraDebugStreams } from '@/components/cameras/live/use-camera-debug-stream';
import { clearCameraListCache } from './useCameras';
import { clearPlaybackCache } from './usePlaybackArchive';

export function useAuth() {
  const router = useRouter();
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [isLoading, setLoading] = useState(true);

  useEffect(() => {
    let isMounted = true;
    getCurrentUser()
      .then((data) => {
        if (isMounted) setUser(data);
      })
      .catch(() => {
        // Có thể chưa đăng nhập hoặc lỗi mạng, middleware/client sẽ xử lý
      })
      .finally(() => {
        if (isMounted) setLoading(false);
      });

    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    const refresh = () => {
      void getCurrentUser()
        .then(setUser)
        .catch(() => {});
    };
    window.addEventListener('camerai-profile-updated', refresh);
    return () => window.removeEventListener('camerai-profile-updated', refresh);
  }, []);

  const handleLogout = useCallback(async () => {
    stopAllWebcamSessions();
    clearCameraDebugStreams();
    clearCameraListCache();
    clearPlaybackCache();
    stopAllCameraReaders();
    try {
      if ((await logout()) === 'redirect') return;
    } catch {
      // bỏ qua lỗi thu hồi token
    }
    router.replace('/login');
    router.refresh();
  }, [router]);

  return {
    user,
    isLoading,
    handleLogout,
  };
}
