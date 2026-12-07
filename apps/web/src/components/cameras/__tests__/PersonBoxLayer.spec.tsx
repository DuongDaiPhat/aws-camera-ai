// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PersonBoxLayer, type DetectedPerson } from '../debug/PersonBoxLayer';

describe('PersonBoxLayer', () => {
  let host: HTMLDivElement;
  let root: Root;

  function renderLayer(props: React.ComponentProps<typeof PersonBoxLayer>) {
    return act(async () => {
      root.render(
        <svg>
          <PersonBoxLayer {...props} />
        </svg>,
      );
    });
  }

  beforeEach(() => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('renders default person box, percentage confidence, and footpoint when enabled', async () => {
    const person: DetectedPerson = {
      id: 'p1',
      x: 0.2,
      y: 0.3,
      width: 0.1,
      height: 0.4,
      confidence: 0.876,
      label: 'Person',
    };
    await renderLayer({ person, showFootpoint: true });

    const rects = host.querySelectorAll('rect');
    expect(rects).toHaveLength(2);
    // Default width=1000, height=562.5
    expect(rects[0].getAttribute('x')).toBe('200');
    expect(rects[0].getAttribute('y')).toBe('168.75');
    expect(rects[0].getAttribute('width')).toBe('100');
    expect(rects[0].getAttribute('height')).toBe('225');
    expect(rects[0].getAttribute('stroke')).toBe('#38bdf8');
    expect(rects[0].getAttribute('fill')).toBe('#38bdf81f');

    // Label 'person' overrides case-insensitive 'Person'
    expect(rects[1].getAttribute('fill')).toBe('#0284c7');
    expect(rects[1].getAttribute('width')).toBe('100');

    const texts = host.querySelectorAll('text');
    expect(texts[0].textContent).toBe('person 88%');

    const footpoint = host.querySelector('.frigate-foot-point');
    expect(footpoint).not.toBeNull();
    const circles = footpoint!.querySelectorAll('circle');
    expect(circles).toHaveLength(2);
    expect(circles[0].getAttribute('cx')).toBe('250');
    expect(circles[0].getAttribute('cy')).toBe('393.75');
    expect(texts[1].textContent).toContain('foot-point');
    expect(texts[1].getAttribute('y')).toBe('409.75');
  });

  it('uses custom known-face label for kind="person", expands labelWidth, and clamps near edges', async () => {
    const person: DetectedPerson = {
      x: 0.95,
      y: 0.01,
      width: 0.05,
      height: 0.2,
      confidence: 0.99,
      label: 'Nguyễn Văn Trường',
    };
    await renderLayer({ person, showFootpoint: false, width: 800, height: 600, kind: 'person' });

    expect(host.querySelector('.frigate-foot-point')).toBeNull();
    const rects = host.querySelectorAll('rect');
    const text = host.querySelector('text')!;
    expect(text.textContent).toBe('Nguyễn Văn Trường 99%');

    const expectedLabelWidth = 'Nguyễn Văn Trường'.length * 7 + 48;
    expect(Number(rects[1].getAttribute('width'))).toBe(expectedLabelWidth);
    // Clamped to width - labelWidth on right edge, and y clamped to 0 / 15 near top edge
    expect(Number(rects[1].getAttribute('x'))).toBe(800 - expectedLabelWidth);
    expect(rects[1].getAttribute('y')).toBe('0');
    expect(text.getAttribute('y')).toBe('15');
  });

  it.each([
    { kind: 'fall' as const, label: 'Té ngã', stroke: '#fbbf24', background: '#92400e' },
    { kind: 'fire' as const, label: 'Lửa', stroke: '#fb7185', background: '#be123c' },
    { kind: 'smoke' as const, label: 'Khói', stroke: '#d8b4fe', background: '#6d28d9' },
  ])(
    'renders kind="$kind" styling and ignores person.label override',
    async ({ kind, label, stroke, background }) => {
      await renderLayer({
        person: { x: 0.1, y: 0.2, width: 0.2, height: 0.3, confidence: 0.75, label: 'ignored' },
        showFootpoint: false,
        kind,
      });

      const rects = host.querySelectorAll('rect');
      expect(rects[0].getAttribute('stroke')).toBe(stroke);
      expect(rects[1].getAttribute('fill')).toBe(background);
      expect(host.querySelector('text')!.textContent).toBe(`${label} 75%`);
    },
  );
});
