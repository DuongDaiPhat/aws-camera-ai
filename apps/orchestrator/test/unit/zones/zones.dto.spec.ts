import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateZoneDto } from '../../../src/zones/dto/create-zone.dto';
import { UpdateZoneDto } from '../../../src/zones/dto/update-zone.dto';

describe('Zones DTO validation', () => {
  const validPolygon = [
    [0.1, 0.1],
    [0.9, 0.1],
    [0.9, 0.9],
  ];

  it('validates CreateZoneDto with string trimming and non-string preservation', () => {
    const valid = plainToInstance(CreateZoneDto, {
      name: '  Hanh lang  ',
      slug: 'hanh_lang_1',
      zoneType: 'RESTRICTED',
      polygon: validPolygon,
      minDwellSeconds: 10,
      activeFrom: '22:00',
      activeTo: '06:00',
      isEnabled: true,
    });
    expect(valid.name).toBe('Hanh lang');
    expect(validateSync(valid)).toHaveLength(0);

    const invalid = plainToInstance(CreateZoneDto, {
      name: 123,
      slug: 'BAD-SLUG',
      zoneType: 'INVALID',
      polygon: [
        [0, 0],
        [1, 1],
      ],
      minDwellSeconds: -1,
      activeFrom: '25:99',
      activeTo: 'bad',
      isEnabled: 'yes',
    });
    expect(invalid.name).toBe(123);
    const errors = validateSync(invalid);
    expect(errors.length).toBeGreaterThanOrEqual(6);
  });

  it('validates UpdateZoneDto for empty, valid partial, and invalid fields', () => {
    const empty = plainToInstance(UpdateZoneDto, {});
    expect(validateSync(empty)).toHaveLength(0);

    const valid = plainToInstance(UpdateZoneDto, {
      name: '  Giuong ngu  ',
      zoneType: 'REST_AREA',
      polygon: validPolygon,
      minDwellSeconds: 300,
      activeFrom: '00:00',
      activeTo: '23:59',
      isEnabled: false,
    });
    expect(valid.name).toBe('Giuong ngu');
    expect(validateSync(valid)).toHaveLength(0);

    const invalid = plainToInstance(UpdateZoneDto, {
      name: 99,
      zoneType: 'UNKNOWN',
      minDwellSeconds: 301,
    });
    expect(invalid.name).toBe(99);
    expect(validateSync(invalid).length).toBeGreaterThanOrEqual(3);
  });
});
