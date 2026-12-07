import {
  getZonePolygonError,
  ZonePolygonConstraint,
} from '../../../src/zones/zone-geometry.validator';

describe('getZonePolygonError', () => {
  it('chap nhan polygon hop le trong khoang chuan hoa', () => {
    const valid = [
      [0.1, 0.1],
      [0.9, 0.1],
      [0.9, 0.9],
      [0.1, 0.9],
    ];
    expect(getZonePolygonError(valid)).toBeNull();
    const constraint = new ZonePolygonConstraint();
    expect(constraint.validate(valid)).toBe(true);
    expect(constraint.validate([])).toBe(false);
    expect(constraint.defaultMessage()).toContain('Polygon');
  });

  it.each([
    [
      'duoi ba dinh',
      [
        [0, 0],
        [1, 1],
      ],
    ],
    ['khong phai mang', 'not-an-array'],
    [
      'dinh khong du 2 toa do',
      [
        [0, 0, 1],
        [1, 0],
        [0, 1],
      ],
    ],
    [
      'toa do NaN hoac khong phai so',
      [
        [0, Number.NaN],
        [1, 0],
        [0, 1],
      ],
    ],
    [
      'ngoai khoang',
      [
        [-0.1, 0],
        [1, 0],
        [0, 1],
      ],
    ],
    [
      'ngoai khoang truc y',
      [
        [0, 0],
        [1, 1.2],
        [0, 1],
      ],
    ],
    [
      'thang hang',
      [
        [0, 0],
        [0.5, 0.5],
        [1, 1],
      ],
    ],
    [
      'tu cat',
      [
        [0, 0],
        [1, 1],
        [0, 1],
        [1, 0],
      ],
    ],
    [
      'dinh cham canh khong lien ke (collinear segment overlap)',
      [
        [0, 0],
        [1, 0],
        [0.5, 0],
        [0.5, 0.5],
      ],
    ],
    [
      'trung dinh',
      [
        [0, 0],
        [1, 0],
        [0, 0],
      ],
    ],
  ])('tu choi polygon %s', (_name, polygon) => {
    expect(getZonePolygonError(polygon)).not.toBeNull();
  });
});
