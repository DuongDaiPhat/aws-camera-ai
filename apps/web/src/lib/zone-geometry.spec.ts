import { describe, expect, it } from 'vitest';
import { getPolygonError, suggestZoneSlug } from './zone-geometry';

describe('zone geometry', () => {
  it('chap nhan polygon hop le', () => {
    expect(
      getPolygonError([
        [0.1, 0.1],
        [0.9, 0.1],
        [0.5, 0.9],
      ]),
    ).toBeNull();
  });

  it('tu choi polygon thang hang va tu cat', () => {
    expect(
      getPolygonError([
        [0, 0],
        [0.5, 0.5],
        [1, 1],
      ]),
    ).not.toBeNull();
    expect(
      getPolygonError([
        [0, 0],
        [1, 1],
        [0, 1],
        [1, 0],
      ]),
    ).not.toBeNull();
  });

  it('sinh slug khong dau cho ten tieng Viet', () => {
    expect(suggestZoneSlug('Bếp tầng 1')).toBe('bep_tang_1');
    expect(suggestZoneSlug('Đường đi phòng ngủ')).toBe('duong_di_phong_ngu');
  });

  it('rejects polygons with too few points, out-of-range coordinates, or duplicate vertices', () => {
    expect(
      getPolygonError([
        [0, 0],
        [1, 1],
      ]),
    ).toBe('Cần ít nhất 3 đỉnh.');
    expect(
      getPolygonError([
        [-0.1, 0],
        [0.5, 0],
        [0.5, 0.5],
      ]),
    ).toBe('Tọa độ phải nằm trong ảnh.');
    expect(
      getPolygonError([
        [0, 1.2],
        [0.5, 0],
        [0.5, 0.5],
      ]),
    ).toBe('Tọa độ phải nằm trong ảnh.');
    expect(
      getPolygonError([
        [0, 0],
        [1, 1],
        [1, 0],
        [0, 0.5],
      ]),
    ).toBe('Polygon không được tự cắt.');
    expect(
      getPolygonError([
        [Number.NaN, 0.2],
        [0.5, 0],
        [0.5, 0.5],
      ]),
    ).toBe('Tọa độ phải nằm trong ảnh.');
    expect(
      getPolygonError([
        [0.1, 0.1],
        [0.1, 0.1],
        [0.5, 0.5],
      ]),
    ).toBe('Các đỉnh không được trùng nhau.');
  });

  it('normalizes leading digits, short names, and long names when building slug', () => {
    expect(suggestZoneSlug('123 Khu cấm')).toBe('zone_123_khu_cam');
    expect(suggestZoneSlug('a')).toBe('zone_moi');
    expect(suggestZoneSlug('')).toBe('zone_');
    expect(suggestZoneSlug('Vùng '.repeat(30)).length).toBe(64);
  });
});
