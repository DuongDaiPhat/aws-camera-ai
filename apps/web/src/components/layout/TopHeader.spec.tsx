import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { TopHeader } from './TopHeader';

function render(pendingCount: number | null): string {
  return renderToStaticMarkup(<TopHeader pendingCount={pendingCount} />);
}

describe('trạng thái cảnh báo trên dashboard', () => {
  it('hiển thị số cảnh báo đang chờ xử lý thay vì khẳng định ngôi nhà an toàn', () => {
    expect(render(1)).toContain('1 cảnh báo đang chờ xử lý.');
    expect(render(1)).not.toContain('Mọi thứ trong nhà đang an toàn');
  });
  it('mô tả việc không có cảnh báo đang chờ mà không đảm bảo an toàn vật lý', () => {
    expect(render(0)).toContain('Không có cảnh báo đang chờ xử lý.');
  });
  it('báo trạng thái chưa xác định khi dữ liệu thống kê chưa sẵn sàng', () => {
    expect(render(null)).toContain('Đang đồng bộ trạng thái cảnh báo.');
    expect(render(null)).not.toContain('Không có cảnh báo đang chờ xử lý.');
  });

  it('giới hạn hiển thị huy hiệu ở mức 99+ nhưng vẫn giữ nguyên số lượng đầy đủ cho trình đọc màn hình', () => {
    const markup = render(100);

    expect(markup).toContain('>99+</span>');
    expect(markup).toContain('aria-label="Xem 100 cảnh báo đang chờ xử lý"');
    expect(markup).toContain('100 cảnh báo đang chờ xử lý.');
  });
});
