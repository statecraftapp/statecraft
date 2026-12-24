/**
 * Coordinate math for translating between host-viewport space and the local
 * coordinate space inside a state-frame iframe. The iframe is embedded inside
 * a CSS-transformed parent (canvas zoom), so its rendered size differs from
 * its intrinsic `offsetWidth`. Because the iframe shares the host's viewport,
 * `getBoundingClientRect()` on elements *inside* the iframe already returns
 * host-viewport coords. Only `PointerEvent.clientX/Y` fired inside the iframe
 * document are iframe-local and need translation.
 */

export function frameScale(iframe: HTMLIFrameElement): number {
    const rect = iframe.getBoundingClientRect();
    const intrinsic = iframe.offsetWidth;
    return intrinsic > 0 ? rect.width / intrinsic : 1;
}

export function toHostCoords(
    iframe: HTMLIFrameElement,
    clientX: number,
    clientY: number,
): { x: number; y: number } {
    const rect = iframe.getBoundingClientRect();
    const scale = frameScale(iframe);
    return {
        x: rect.left + clientX * scale,
        y: rect.top + clientY * scale,
    };
}

export function toFrameLocalCoords(
    iframe: HTMLIFrameElement,
    hostClientX: number,
    hostClientY: number,
): { x: number; y: number } {
    const rect = iframe.getBoundingClientRect();
    const scale = frameScale(iframe) || 1;
    return {
        x: (hostClientX - rect.left) / scale,
        y: (hostClientY - rect.top) / scale,
    };
}
