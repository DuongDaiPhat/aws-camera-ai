// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CameraLensFluentIcon,
  ChannelFluentIcon,
  CheckBadgeFluentIcon,
  ClockFluentIcon,
  EmergencyPhoneFluentIcon,
  FlagAlertFluentIcon,
  FlameFluentIcon,
  ShieldCheckFluentIcon,
  SirenFluentIcon,
  SnapshotFrameFluentIcon,
  VideoReelFluentIcon,
  ZonePinFluentIcon,
} from './FireAlertIcons';

let root: Root;
let container: HTMLDivElement;

describe('FireAlertIcons', () => {
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('renders all exported Fluency SVG icons and ChannelFluentIcon variants', () => {
    act(() => {
      root.render(
        <div>
          <FlameFluentIcon />
          <SirenFluentIcon />
          <ShieldCheckFluentIcon />
          <EmergencyPhoneFluentIcon />
          <CameraLensFluentIcon />
          <ZonePinFluentIcon />
          <ClockFluentIcon />
          <SnapshotFrameFluentIcon />
          <VideoReelFluentIcon />
          <FlagAlertFluentIcon />
          <CheckBadgeFluentIcon />
          <ChannelFluentIcon channel="TELEGRAM" />
          <ChannelFluentIcon channel="CONNECT_CALL" />
          <ChannelFluentIcon channel="SNS_SMS" />
          <ChannelFluentIcon channel="SNS_EMAIL" />
          <ChannelFluentIcon channel="DASHBOARD" />
        </div>,
      );
    });

    const svgs = container.querySelectorAll('svg');
    expect(svgs.length).toBe(16);
  });
});
