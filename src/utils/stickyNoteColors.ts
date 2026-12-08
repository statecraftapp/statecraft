// Sticky-note color palette, shared between the canvas-bundle StickyNotesLayer
// and the editor-side PropertiesPanel (sticky-note color swatches). Lives here
// so neither bundle has to import the other's component module just for the
// constant.
export const COLORS: Record<string, { bg: string; border: string }> = {
    yellow: { bg: '#fff5a8', border: '#f2d94e' },
    pink: { bg: '#ffc9d8', border: '#e895ac' },
    blue: { bg: '#b8e0ff', border: '#6ab2e5' },
    green: { bg: '#c9f2c9', border: '#7bc97b' },
    purple: { bg: '#d9c9ff', border: '#a283e0' },
};
