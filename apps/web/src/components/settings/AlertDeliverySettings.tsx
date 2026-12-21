'use client';

import type { components } from '@cam/contracts';
import { useEffect, useState, type FormEvent } from 'react';
import { apiFetch } from '@/lib/api-client';
import styles from './settings-view.module.css';

type EmailSettings = components['schemas']['EmailAlertSettings'];
type PhoneSettings = components['schemas']['PhoneAlertSettings'];
const ROOT = '/account/alert-delivery';

function useDeliverySettings<T>(channel: 'email' | 'phone') {
  const path = ROOT + '/' + channel;
  const [state, setState] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const fail = (value: unknown) =>
    setError(value instanceof Error ? value.message : 'Không thể cập nhật cài đặt.');

  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      void apiFetch<T>(path, { signal: controller.signal })
        .then(setState)
        .catch((value: unknown) => {
          if (!controller.signal.aborted) fail(value);
        });
    };
    load();
    if (channel !== 'phone') return () => controller.abort();
    const onProfileUpdated = (event: Event) => {
      if (event instanceof CustomEvent && event.detail === 'phone-delivery') return;
      load();
    };
    window.addEventListener('camerai-profile-updated', onProfileUpdated);
    return () => {
      controller.abort();
      window.removeEventListener('camerai-profile-updated', onProfileUpdated);
    };
  }, [channel, path]);

  async function update(
    body: unknown,
    action: '' | '/verify' | '/request-otp' = '',
  ): Promise<T | null> {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = await apiFetch<T>(path + action, {
        method: action ? 'POST' : 'PUT',
        body: JSON.stringify(body),
      });
      setState(next);
      return next;
    } catch (value) {
      fail(value);
      return null;
    } finally {
      setBusy(false);
    }
  }
  return { state, setState, error, notice, setNotice, busy, update };
}

function PhoneSettingsForm() {
  const { state, error, notice, setNotice, busy, update } =
    useDeliverySettings<PhoneSettings>('phone');
  if (!state)
    return <p role={error ? 'alert' : 'status'}>{error || 'Đang tải cài đặt điện thoại…'}</p>;
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void update({
      callEnabled: data.has('call'),
      smsEnabled: data.has('sms'),
      phone: String(data.get('phone') ?? '').trim() || null,
    }).then((next) => {
      if (!next) return;
      setNotice(
        next.phone ? `Đã lưu số điện thoại ${next.phone}.` : 'Đã xóa số điện thoại nhận cảnh báo.',
      );
      window.dispatchEvent(
        new CustomEvent('camerai-profile-updated', { detail: 'phone-delivery' }),
      );
    });
  };
  return (
    <section className={styles.ruleCard}>
      <div className={styles.cardHeader}>
        <h4>Cuộc gọi và SMS</h4>
      </div>
      <div className={styles.alertDeliveryBody}>
        <form
          onSubmit={save}
          key={JSON.stringify([
            state.callEnabled,
            state.smsEnabled,
            state.phone,
            state.accountPhone,
          ])}
        >
          <label className={styles.viewerToggleRow}>
            <span>Nhận cuộc gọi cảnh báo</span>
            <input name="call" type="checkbox" defaultChecked={state.callEnabled} disabled={busy} />
          </label>
          <label className={styles.viewerToggleRow}>
            <span>Nhận SMS cảnh báo</span>
            <input
              name="sms"
              type="checkbox"
              defaultChecked={state.smsEnabled}
              disabled={busy || (!state.smsAvailable && !state.smsEnabled)}
            />
          </label>
          <label className={styles.alertDeliveryField}>
            Số điện thoại nhận cảnh báo
            <input
              name="phone"
              type="tel"
              placeholder={state.accountPhone ?? '0901234567 hoặc +84901234567'}
              maxLength={16}
              defaultValue={state.phone ?? state.accountPhone ?? ''}
              disabled={busy}
            />
          </label>
          <p className={styles.viewerHint}>
            Nhập số điện thoại (hỗ trợ 0... hoặc +84...). Để trống và bấm lưu để xóa số điện thoại.
          </p>
          <p className={styles.viewerHint}>
            Khi sự kiện của camera bạn được quyền xem chuyển sang leo thang, hệ thống có thể gọi đến
            số đã xác minh bằng OTP nếu bạn bật nhận cuộc gọi.
          </p>
          <button type="submit" disabled={busy}>
            Lưu cài đặt điện thoại
          </button>
        </form>
        {!(state.callAvailable && state.smsAvailable) && (
          <p className={styles.viewerHint}>
            {!state.callAvailable && !state.smsAvailable
              ? 'Cuộc gọi và SMS chưa được cấu hình ở môi trường này.'
              : !state.callAvailable
                ? 'Cuộc gọi chưa được cấu hình ở môi trường này.'
                : 'Cảnh báo SMS chưa được cấu hình ở môi trường này.'}
          </p>
        )}
        {state.status === 'PENDING' && state.callEnabled && (
          <div>
            {state.otpAvailable ? (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void update({}, '/request-otp').then((next) => {
                    if (next?.otpSent) setNotice('Đã gửi mã OTP. Mã có hiệu lực trong 5 phút.');
                  })
                }
              >
                {state.otpSent ? 'Gửi lại mã OTP' : 'Gửi mã OTP'}
              </button>
            ) : (
              <p className={styles.viewerHint}>Dịch vụ gửi mã OTP chưa được cấu hình.</p>
            )}
          </div>
        )}
        {state.status === 'PENDING' && state.callEnabled && state.otpSent && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void update(
                { code: String(new FormData(event.currentTarget).get('code')) },
                '/verify',
              ).then((next) => {
                if (next) setNotice('Đã xác minh số điện thoại.');
              });
            }}
          >
            <label className={styles.alertDeliveryField}>
              Mã xác minh
              <input
                name="code"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                disabled={busy}
              />
            </label>
            <button type="submit" disabled={busy}>
              Xác minh số điện thoại
            </button>
          </form>
        )}
        <p role="status">
          {state.status === 'VERIFIED'
            ? `Đã xác minh số điện thoại ${state.phone}`
            : state.status === 'PENDING'
              ? 'Số điện thoại chưa xác minh OTP'
              : 'Đã tắt cảnh báo qua điện thoại'}
        </p>
        {notice && (
          <p className={styles.viewerSavedNotice} role="status">
            {notice}
          </p>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </section>
  );
}

function EmailSettingsForm() {
  const { state, setState, error, notice, setNotice, busy, update } =
    useDeliverySettings<EmailSettings>('email');
  const pending =
    (state?.status === 'PENDING' && state.confirmationSent) ||
    Boolean(state?.pendingEmail && state.pendingConfirmationSent);
  useEffect(() => {
    if (!pending || busy) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      void apiFetch<EmailSettings>(ROOT + '/email', { signal: controller.signal })
        .then((next) => {
          if (!controller.signal.aborted) {
            setState(next);
            if (next.status === 'VERIFIED' && !next.pendingEmail) setNotice('');
          }
        })
        .catch(() => undefined);
    }, 10_000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [busy, pending, setNotice, setState]);
  if (!state) return <p role={error ? 'alert' : 'status'}>{error || 'Đang tải cài đặt email…'}</p>;
  const displayEmail = state.pendingEmail ?? state.email;
  return (
    <section className={styles.ruleCard}>
      <div className={styles.cardHeader}>
        <h4>Email</h4>
      </div>
      <div className={styles.alertDeliveryBody}>
        <form
          key={JSON.stringify([state.enabled, state.email, state.pendingEmail ?? null])}
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void update({
              enabled: data.has('emailEnabled'),
              email: String(data.get('email') ?? '').trim() || undefined,
            }).then((next) => {
              if (!next) return;
              setNotice(
                !next.enabled
                  ? 'Đã tắt cảnh báo qua email.'
                  : next.pendingEmail
                    ? next.pendingConfirmationSent
                      ? `Đã gửi thư xác nhận tới ${next.pendingEmail}. Email hiện tại (${next.email}) vẫn nhận cảnh báo cho đến khi bạn xác nhận.`
                      : `Chưa gửi được thư xác nhận tới ${next.pendingEmail}. Email hiện tại (${next.email}) vẫn đang hoạt động.`
                    : 'Đã lưu cài đặt email.',
              );
            });
          }}
        >
          <label className={styles.viewerToggleRow}>
            <span>Nhận email cảnh báo</span>
            <input
              type="checkbox"
              name="emailEnabled"
              defaultChecked={state.enabled}
              disabled={busy || (!state.available && !state.enabled)}
            />
          </label>
          <label className={styles.alertDeliveryField}>
            Email nhận cảnh báo
            <input
              type="email"
              name="email"
              maxLength={254}
              placeholder={state.accountEmail}
              defaultValue={displayEmail !== state.accountEmail ? displayEmail : ''}
              disabled={busy}
            />
          </label>
          <p className={styles.viewerHint}>
            Để trống để dùng email tài khoản. Khi bật hoặc đổi email, hãy mở thư xác nhận.
          </p>
          <button type="submit" disabled={busy || !(state.available || state.enabled)}>
            Lưu cài đặt email
          </button>
        </form>
        <p role="status">
          {!state.available
            ? 'Email chưa được cấu hình ở môi trường này.'
            : state.status === 'VERIFIED'
              ? `Đã bật email cho ${state.email}`
              : pending
                ? `Chờ xác nhận qua thư gửi đến ${state.email}`
                : state.status === 'PENDING'
                  ? 'Chưa gửi được thư xác nhận. Hãy lưu lại để thử lại.'
                  : 'Đã tắt cảnh báo qua email'}
        </p>
        {state.available && state.enabled && state.pendingEmail && (
          <p className={styles.viewerHint} role="status">
            {state.pendingConfirmationSent
              ? `Đang chờ xác nhận đổi sang ${state.pendingEmail} (email ${state.email} vẫn nhận cảnh báo cho đến khi bạn xác nhận).`
              : `Chưa gửi được thư xác nhận tới ${state.pendingEmail}. Hãy lưu lại để thử lại (email ${state.email} vẫn đang hoạt động).`}
          </p>
        )}
        {notice && (
          <p className={styles.viewerSavedNotice} role="status">
            {notice}
          </p>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </section>
  );
}

export function AlertDeliverySettings() {
  return (
    <section className={styles.alertDeliverySection} aria-label="Kênh nhận cảnh báo cá nhân">
      <h3>Kênh nhận cảnh báo cá nhân</h3>
      <div className={styles.viewerGrid}>
        <PhoneSettingsForm />
        <EmailSettingsForm />
      </div>
    </section>
  );
}
