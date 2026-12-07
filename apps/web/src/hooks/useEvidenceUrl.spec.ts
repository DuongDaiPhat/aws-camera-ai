// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useEvidenceUrl } from './useEvidenceUrl';

let root: Root;
let container: HTMLDivElement;

describe('useEvidenceUrl', () => {
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('retains signed URL across presigned query refreshes until base path changes or previous URL fails', () => {
    let resolved: string | null = null;
    function Harness({ incoming, failed }: { incoming: string | null; failed: boolean }) {
      resolved = useEvidenceUrl(incoming, failed);
      return null;
    }

    act(() => root.render(React.createElement(Harness, { incoming: null, failed: false })));
    expect(resolved).toBeNull();

    // First valid URL is adopted
    act(() =>
      root.render(
        React.createElement(Harness, {
          incoming: 'https://s3.local/snap/e1.jpg?sig=1',
          failed: false,
        }),
      ),
    );
    expect(resolved).toBe('https://s3.local/snap/e1.jpg?sig=1');

    // Same base path with refreshed signature preserves currently loaded URL while not failed
    act(() =>
      root.render(
        React.createElement(Harness, {
          incoming: 'https://s3.local/snap/e1.jpg?sig=2',
          failed: false,
        }),
      ),
    );
    expect(resolved).toBe('https://s3.local/snap/e1.jpg?sig=1');

    // Once previous URL is marked failed, updates to the newly incoming URL
    act(() =>
      root.render(
        React.createElement(Harness, {
          incoming: 'https://s3.local/snap/e1.jpg?sig=2',
          failed: true,
        }),
      ),
    );
    expect(resolved).toBe('https://s3.local/snap/e1.jpg?sig=2');

    // Different base path swaps immediately even when failed=false
    act(() =>
      root.render(
        React.createElement(Harness, {
          incoming: 'https://s3.local/snap/e2.jpg?sig=3',
          failed: false,
        }),
      ),
    );
    expect(resolved).toBe('https://s3.local/snap/e2.jpg?sig=3');

    // Null clears active URL
    act(() => root.render(React.createElement(Harness, { incoming: null, failed: false })));
    expect(resolved).toBeNull();
  });
});
