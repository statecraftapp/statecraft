import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getCanvasOrigin } from '../../bridge/origins';
import {
    SURFACE_INIT,
    SURFACE_READY,
    buildCanvasSurfaceUrl,
    type CanvasSurfaceKind,
    type SurfaceInitMessage,
    type SurfaceReadyMessage,
} from '../../bridge/surfaceBridge';

const GRACE_AFTER_LOAD_MS = 4000;

interface Props {
    surface: CanvasSurfaceKind;
    ariaLabel: string;
    onPort: (port: MessagePort | null) => void;
}

/**
 * Cross-origin iframe wrapper mounted by editor preview surfaces (`PlayRoute`,
 * `PaletteTilePreview`, `paletteCaptureRig`). Loads `canvas.html?surface=…` on
 * `canvas.<host>` and completes the origin-verified `MessageChannel` handshake,
 * so design-system bundles, `additionalModules` and state JSX never execute in
 * the editor's origin (issue #311).
 */
export const CanvasSurfaceFrame: React.FC<Props> = ({ surface, ariaLabel, onPort }) => {
    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const onPortRef = useRef(onPort);
    onPortRef.current = onPort;

    const [reloadNonce, setReloadNonce] = useState(0);
    const connectedRef = useRef(false);
    const graceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const src = useMemo(() => buildCanvasSurfaceUrl(surface, reloadNonce), [surface, reloadNonce]);

    useEffect(() => {
        const iframe = iframeRef.current;
        if (!iframe) return;

        const expectedOrigin = getCanvasOrigin();
        let disposed = false;
        let lastInstanceId: string | null = null;
        let ownedPort: MessagePort | null = null;

        const closeOwned = () => {
            if (!ownedPort) return;
            ownedPort.close();
            ownedPort = null;
            connectedRef.current = false;
            onPortRef.current(null);
        };

        const onMessage = (event: MessageEvent) => {
            if (disposed) return;
            if (event.origin !== expectedOrigin) return;
            if (event.source !== iframe.contentWindow) return;

            const data = event.data as SurfaceReadyMessage | undefined;
            if (!data || data.type !== SURFACE_READY || data.surface !== surface) return;
            if (data.instanceId === lastInstanceId) return;
            lastInstanceId = data.instanceId;

            if (graceTimerRef.current) {
                clearTimeout(graceTimerRef.current);
                graceTimerRef.current = null;
            }
            closeOwned();

            const channel = new MessageChannel();
            ownedPort = channel.port1;
            connectedRef.current = true;

            const initMessage: SurfaceInitMessage = {
                type: SURFACE_INIT,
                ports: [channel.port2],
            };
            iframe.contentWindow?.postMessage(initMessage, expectedOrigin, [channel.port2]);
            onPortRef.current(channel.port1);
        };

        window.addEventListener('message', onMessage);
        return () => {
            disposed = true;
            if (graceTimerRef.current) {
                clearTimeout(graceTimerRef.current);
                graceTimerRef.current = null;
            }
            window.removeEventListener('message', onMessage);
            closeOwned();
        };
    }, [surface]);

    const handleLoad = useCallback(() => {
        if (connectedRef.current) return;
        if (graceTimerRef.current) clearTimeout(graceTimerRef.current);
        graceTimerRef.current = setTimeout(() => {
            if (!connectedRef.current) {
                setReloadNonce((n) => n + 1);
            }
        }, GRACE_AFTER_LOAD_MS);
    }, []);

    return (
        <iframe
            ref={iframeRef}
            src={src}
            aria-label={ariaLabel}
            sandbox="allow-scripts allow-same-origin"
            onLoad={handleLoad}
            style={{
                width: '100%',
                height: '100%',
                border: 0,
                display: 'block',
                background: 'transparent',
            }}
        />
    );
};
