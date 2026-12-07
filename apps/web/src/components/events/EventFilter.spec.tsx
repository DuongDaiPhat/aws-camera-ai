// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventFilter } from './EventFilter';

let root: Root;
let container: HTMLDivElement;

describe('EventFilter', () => {
  beforeEach(() => {
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready: Promise.resolve() },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('renders counts across all tabs and triggers onSelectTab', () => {
    const onSelectTab = vi.fn();
    act(() => {
      root.render(
        <EventFilter
          activeTab="URGENT"
          onSelectTab={onSelectTab}
          counts={{ all: 10, urgent: 3, safe: 5, info: 2 }}
        />,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons).toHaveLength(4);
    expect(buttons[1]?.getAttribute('aria-selected')).toBe('true');
    expect(buttons[0]?.textContent).toContain('10');

    act(() => {
      buttons[2]?.click();
    });
    expect(onSelectTab).toHaveBeenCalledWith('SAFE');
  });
});
