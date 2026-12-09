// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CameraDemoHUD } from './CameraDemoHUD';
import { CAMERA_FEATURES } from './camera-features';
import LoginPage, { metadata } from '@/app/login/page';

vi.mock('@/app/login/LoginForm', () => ({
  LoginForm: () => <div data-testid="login-form">MockLoginForm</div>,
}));

vi.mock('@/app/login/login-camera.jpg', () => ({
  default: { src: '/mock-login-bg.jpg' },
}));

describe('CameraDemoHUD & LoginPage', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('tra ve null khi feature khong hop le va render trang thai + nut dong khi chon feature', async () => {
    const onClose = vi.fn();
    await act(async () => root.render(<CameraDemoHUD feature={null} onClose={onClose} />));
    expect(host.innerHTML).toBe('');

    for (const item of CAMERA_FEATURES) {
      await act(async () => root.render(<CameraDemoHUD feature={item.id} onClose={onClose} />));
      expect(host.textContent).toContain(item.title);
      expect(host.textContent).toContain(item.result);
    }

    const closeBtn = host.querySelector('button[aria-label="Đóng mô phỏng"]') as HTMLButtonElement;
    await act(async () => closeBtn.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('render LoginPage kem metadata dung chuẩn', async () => {
    expect(metadata.title).toContain('Argus AI');
    await act(async () => root.render(<LoginPage />));
    expect(host.textContent).toContain('Argus AI');
    expect(host.textContent).toContain('Đăng nhập');
    expect(host.textContent).toContain('MockLoginForm');
  });
});
