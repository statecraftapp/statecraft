/**
 * Editor side of the Play surface (`canvas.html?surface=play`).
 *
 * The Play frame runs on the canvas origin, so the editor never touches its
 * document. It sends the design system and the state to show over a
 * `MessagePort`, and reads back the frame's progress and clicks on
 * transitions. `CanvasSurfaceFrame` hands over the port only after an
 * origin-checked and source-checked handshake.
 */

import {
  onPortMessage,
  postOnPort,
  type PlaySurfaceToCanvasMessage,
  type PlaySurfaceToEditorMessage,
} from '../bridge/surfaceBridge';
import type { FrameStage } from '../components/frameHost/useFrameMountStatus';
import type { Transition } from '../types';
import type { DesignSystemAdapter, ThemeMode } from '../types/designSystem';

export interface PlayFrameStatus {
  frameReady: boolean;
  stage: FrameStage;
  fontsReady: boolean;
  error: string | null;
}

export const INITIAL_PLAY_STATUS: PlayFrameStatus = {
  frameReady: false,
  stage: 'booting',
  fontsReady: false,
  error: null,
};

/** Call the matching handler for each message from the Play surface. */
export function listenToPlaySurface(
  port: MessagePort,
  handlers: {
    onStatus: (status: PlayFrameStatus) => void;
    onNavigate: (toStateId: string) => void;
    /** Escape was pressed with focus inside the Play frame. */
    onEscape?: () => void;
  },
): () => void {
  return onPortMessage<PlaySurfaceToEditorMessage>(port, (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'play:status') {
      handlers.onStatus({
        frameReady: msg.frameReady,
        stage: msg.stage,
        fontsReady: msg.fontsReady,
        error: msg.error,
      });
    } else if (msg.kind === 'play:navigate' && typeof msg.toStateId === 'string') {
      handlers.onNavigate(msg.toStateId);
    } else if (msg.kind === 'play:escape') {
      handlers.onEscape?.();
    }
  });
}

export function sendPlayAdapter(port: MessagePort, adapter: DesignSystemAdapter): void {
  postOnPort<PlaySurfaceToCanvasMessage>(port, { kind: 'play:set-adapter', adapter });
}

export function sendPlayRender(
  port: MessagePort,
  render: {
    stateId: string;
    codeToRender: string;
    framework: 'react' | 'vue';
    themeMode: ThemeMode;
    transitions: Transition[];
  },
): void {
  postOnPort<PlaySurfaceToCanvasMessage>(port, { kind: 'play:render', ...render });
}
