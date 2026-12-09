// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TopHeader } from './TopHeader';

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 31, 12));
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('TopHeader quản trị trên di động', () => {
  it('hiển thị tiêu đề quản trị trên di động và mở điều hướng qua menu được truyền vào', async () => {
    const openMenu = vi.fn();
    const viewEvents = vi.fn();
    await act(async () =>
      root.render(
        <TopHeader
          mobileOnly
          menuControl={
            <button type="button" onClick={openMenu}>
              Mở menu quản trị
            </button>
          }
          userName="An"
          pageTitle="Nhật ký kiểm toán"
          isDashboard={false}
          showCalendar={false}
          notificationControl={false}
          onViewEvents={viewEvents}
        />,
      ),
    );

    const header = container.querySelector('header');
    expect(header?.getAttribute('data-mobile-only')).toBe('true');
    expect(header?.getAttribute('data-mobile-bar')).toBe('true');
    expect(header?.querySelector('h1')?.textContent).toBe('Nhật ký kiểm toán');
    expect(header?.querySelector('p')?.textContent).toContain('Xin chào, An.');
    expect(container.querySelector('[aria-label="Lịch tuần"]')).toBeNull();
    expect(container.querySelector('[aria-label="Mở lịch"]')).toBeNull();
    expect(container.querySelector('[aria-label="Xem cảnh báo"]')).toBeNull();
    const menu = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Mở menu quản trị',
    );
    expect(menu).toBeDefined();
    await act(async () => menu!.click());
    expect(openMenu).toHaveBeenCalledOnce();
    expect(viewEvents).not.toHaveBeenCalled();
  });
});

describe('lịch và bộ lọc trên TopHeader', () => {
  it('mở và thu gọn lịch di động bằng cùng một nút chuyển đổi hỗ trợ truy cập', async () => {
    await act(async () => root.render(<TopHeader />));
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Mở lịch"]')!;
    const calendar = container.querySelector('[data-open]');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(calendar?.getAttribute('data-open')).toBe('false');

    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-label')).toBe('Thu gọn lịch');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(calendar?.getAttribute('data-open')).toBe('true');

    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(calendar?.getAttribute('data-open')).toBe('false');
  });

  it('di chuyển qua mốc giao thừa sang năm mới và quay lại đúng tuần hiện tại', async () => {
    await act(async () => root.render(<TopHeader userName="Minh" />));
    expect(container.querySelector('[aria-current="date"] time')?.getAttribute('dateTime')).toBe(
      '2026-12-31',
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Tuần sau"]')?.click(),
    );
    expect(container.textContent).toContain('Tháng 1, 2027');
    expect(container.querySelector('[aria-current="date"]')).toBeNull();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Về hôm nay"]')?.click(),
    );
    expect(container.querySelector('[aria-current="date"] time')?.getAttribute('dateTime')).toBe(
      '2026-12-31',
    );
    vi.setSystemTime(new Date(2027, 0, 1, 0, 1));
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(container.querySelector('[aria-current="date"] time')?.getAttribute('dateTime')).toBe(
      '2027-01-01',
    );
  });

  it('yêu cầu tuần trước ở chế độ lịch cố định và phản ánh ngày được kiểm soát', async () => {
    const selectDate = vi.fn();
    const today = new Date(2026, 11, 31, 12);
    const previousWeek = new Date(2026, 11, 24, 12);
    await act(async () =>
      root.render(
        <TopHeader
          collapseCalendarOnMobile={false}
          selectedDate={today}
          onSelectDate={selectDate}
        />,
      ),
    );

    expect(container.querySelector('[aria-label="Mở lịch"]')).toBeNull();
    expect(container.querySelector('[data-collapsible]')?.getAttribute('data-collapsible')).toBe(
      'false',
    );
    const back = container.querySelector<HTMLButtonElement>('[aria-label="Tuần trước"]')!;
    await act(async () => back.click());
    expect(selectDate).toHaveBeenCalledOnce();
    expect(selectDate).toHaveBeenCalledWith(previousWeek);
    expect(container.querySelector('[aria-pressed="true"] time')?.getAttribute('datetime')).toBe(
      '2026-12-31',
    );

    await act(async () =>
      root.render(
        <TopHeader
          collapseCalendarOnMobile={false}
          selectedDate={previousWeek}
          onSelectDate={selectDate}
        />,
      ),
    );
    expect(container.querySelector('[aria-pressed="true"] time')?.getAttribute('datetime')).toBe(
      '2026-12-24',
    );
  });

  it('mở cảnh báo từ biểu tượng chuông và bỏ qua bộ lọc khu vực cùng bản xem trước giao diện', async () => {
    const view = vi.fn();
    await act(async () => root.render(<TopHeader onViewEvents={view} />));
    expect(container.querySelector('[aria-label="Lọc theo khu vực"]')).toBeNull();
    const bell = container.querySelector<HTMLButtonElement>('[aria-label="Xem cảnh báo"]')!;
    expect(container.querySelector('[aria-label^="Giao diện sáng / tối"]')).toBeNull();
    await act(async () => bell.click());
    expect(view).toHaveBeenCalledOnce();
  });
});

describe('bộ chọn ngày tùy ý', () => {
  it('nhảy trực tiếp tới một ngày cục bộ ở xa và quay lại hôm nay', async () => {
    await act(async () => root.render(<TopHeader />));
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Chọn ngày"]')!.click(),
    );
    const popup = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Chọn ngày tháng năm"]',
    )!;
    expect(popup).not.toBeNull();
    expect(container.querySelector('form')).toBeNull();
    const year = popup.querySelector<HTMLInputElement>('[aria-label="Chọn năm"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(year, '2042');
      year.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () =>
      popup.querySelector<HTMLButtonElement>('[aria-label="Chọn tháng"]')!.click(),
    );
    await act(async () =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((option) => option.textContent === 'Tháng 8')!
        .click(),
    );
    await act(async () =>
      popup.querySelector<HTMLButtonElement>('[aria-label="Thứ Bảy, 23 tháng 8, 2042"]')!.click(),
    );
    expect(container.querySelector('[aria-pressed="true"] time')?.getAttribute('dateTime')).toBe(
      '2042-08-23',
    );
    expect(container.textContent).toContain('Tháng 8, 2042');
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Về hôm nay"]')!.click(),
    );
    expect(container.querySelector('[aria-pressed="true"] time')?.getAttribute('dateTime')).toBe(
      '2026-12-31',
    );
  });
});
