// Shared "is the user typing into a field?" check for global keyboard
// shortcuts. Global handlers (undo/redo, tool keys, delete) call this so they
// stand down while focus is in a text-editing surface (INPUT / TEXTAREA /
// SELECT / contentEditable), letting the browser's own field behaviour (native
// undo, caret movement, character delete) win instead.
//
// Pass a keydown event's `target` (the focused element in capture phase) or
// `document.activeElement`. Several older call sites still inline their own
// copy of this; new global shortcuts should import this one.
export function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false
  const tag = el.tagName
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    el.isContentEditable
  )
}
