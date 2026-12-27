import { useEffect, useRef } from 'react'
import diff from 'fast-diff'
import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  StateEffect,
  StateField,
  type ChangeSpec,
  type Extension,
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  tooltips,
  type DecorationSet,
} from '@codemirror/view'
import {
  HighlightStyle,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language'
import { defaultKeymap, indentWithTab } from '@codemirror/commands'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  type CompletionSource,
} from '@codemirror/autocomplete'
import { autoCloseTags, javascript } from '@codemirror/lang-javascript'
import { vue } from '@codemirror/lang-vue'
import { tags as t } from '@lezer/highlight'
import s from './CodeMirrorEditor.module.css'

export interface CodeMirrorEditorProps {
  /** Stable identifier for the current document (e.g. state ID). Changing this
   *  recreates EditorState cleanly so cursor/scroll/search never leak across states. */
  docKey: string
  /** Current code string (already stripped of internal data-pid attributes). */
  value: string
  language: 'jsx' | 'vue'
  wordWrap: boolean
  readOnly: boolean
  onChange: (nextValue: string) => void
  onCursorChange?: (pos: number) => void
  /** Unified undo/redo handlers routed to Y.UndoManager (CM6 local history is disabled). */
  onUndo?: () => void
  onRedo?: () => void
  /** Optional Shift+Alt+F format handler (operates on full data-pid source). */
  onFormat?: () => void
  /** Optional design-system-aware completion source. */
  completionSource?: CompletionSource
  /** Transient highlight range triggered when an element is selected on the canvas. */
  flashRange?: { from: number; to: number; key: number } | null
  /** One-shot jump to a 1-indexed line (e.g. clicking CodeErrorBar). */
  jumpToLine?: { line: number; key: number } | null
  /** Optional 1-indexed line number to tint subtly when a parse/ban error is present. */
  errorLine?: number | null
}

// Marks transactions dispatched from external state sync so onChange and
// onCursorChange do not echo back into ProjectContext.
const remoteSyncAnnotation = Annotation.define<boolean>()

// StateEffect + StateField for transient canvas-selection line flash.
const setFlashLinesEffect = StateEffect.define<{ fromLine: number; toLine: number } | null>()
const flashLineDeco = Decoration.line({ attributes: { class: 'cm-sc-flash' } })

const flashField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(decos, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setFlashLinesEffect)) {
        if (!effect.value) return Decoration.none
        const { fromLine, toLine } = effect.value
        const total = tr.state.doc.lines
        const start = Math.max(1, Math.min(fromLine, total))
        const end = Math.max(start, Math.min(toLine, total))
        const ranges = []
        for (let lineNum = start; lineNum <= end; lineNum++) {
          const line = tr.state.doc.line(lineNum)
          ranges.push(flashLineDeco.range(line.from))
        }
        return Decoration.set(ranges)
      }
    }
    return tr.docChanged ? decos.map(tr.changes) : decos
  },
  provide: (f) => EditorView.decorations.from(f),
})

// StateEffect + StateField for subtle error-line tint.
const setErrorLineEffect = StateEffect.define<number | null>()
const errorLineDeco = Decoration.line({ attributes: { class: 'cm-sc-error-line' } })

const errorLineField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(decos, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setErrorLineEffect)) {
        if (effect.value == null) return Decoration.none
        const lineNum = Math.max(1, Math.min(effect.value, tr.state.doc.lines))
        return Decoration.set([errorLineDeco.range(tr.state.doc.line(lineNum).from)])
      }
    }
    return tr.docChanged ? decos.map(tr.changes) : decos
  },
  provide: (f) => EditorView.decorations.from(f),
})

// Exact 3-color Chalk / Iron syntax palette matching src/ui/Root/global.css:
// tags & keywords → --syn-tag, attrs & literals → --syn-attr, strings → --syn-str,
// punctuation & comments → --text-3, primary content → --text-0.
const chalkHighlightStyle = HighlightStyle.define([
  { tag: [t.tagName, t.keyword, t.operator, t.typeName, t.className], color: 'var(--syn-tag)' },
  { tag: [t.attributeName, t.propertyName, t.number, t.bool, t.atom], color: 'var(--syn-attr)' },
  { tag: [t.string, t.attributeValue, t.special(t.string)], color: 'var(--syn-str)' },
  { tag: [t.angleBracket, t.bracket, t.brace, t.paren, t.punctuation, t.separator], color: 'var(--text-3)' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: 'var(--text-3)', fontStyle: 'italic' },
  { tag: [t.content, t.variableName, t.function(t.variableName)], color: 'var(--text-0)' },
])

// Body-portaled tooltip & autocomplete base theme so popovers never clip inside
// `.window { overflow: hidden }` and read natively in Chalk / Iron.
const tooltipBaseTheme = EditorView.baseTheme({
  '.cm-tooltip': {
    zIndex: '200',
    backgroundColor: 'var(--material-glass)',
    backdropFilter: 'var(--backdrop-blur)',
    WebkitBackdropFilter: 'var(--backdrop-blur)',
    border: '1px solid var(--material-border)',
    borderRadius: 'var(--r-card)',
    boxShadow: 'var(--shadow-popover)',
    color: 'var(--text-0)',
    fontFamily: 'var(--font-sans)',
    fontSize: 'var(--fs-xs)',
    overflow: 'hidden',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--fs-xs)',
    maxHeight: '188px',
    minWidth: '180px',
    maxWidth: '300px',
    padding: 'var(--space-1)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 'var(--space-2)',
    padding: '3px var(--space-2)',
    borderRadius: 'var(--r-chip)',
    color: 'var(--text-0)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 16%, transparent)',
    color: 'var(--text-0)',
  },
  '.cm-completionIcon': {
    display: 'none',
  },
  '.cm-completionLabel': {
    fontWeight: 'var(--fw-medium)',
  },
  '.cm-completionMatchedText': {
    textDecoration: 'none',
    color: 'var(--accent)',
    fontWeight: 'var(--fw-semibold)',
  },
  '.cm-completionDetail': {
    marginLeft: 'auto',
    fontFamily: 'var(--font-sans)',
    fontStyle: 'normal',
    fontSize: 'var(--fs-2xs)',
    color: 'var(--text-3)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    maxWidth: '140px',
  },
})

function languageExtension(lang: 'jsx' | 'vue'): Extension {
  return lang === 'vue' ? vue() : [javascript({ jsx: true }), autoCloseTags]
}

function diffToChanges(prev: string, next: string): ChangeSpec[] {
  const ops = diff(prev, next)
  const changes: ChangeSpec[] = []
  let pos = 0
  for (const [op, text] of ops) {
    if (op === 0) {
      pos += text.length
    } else if (op === -1) {
      changes.push({ from: pos, to: pos + text.length, insert: '' })
      pos += text.length
    } else {
      changes.push({ from: pos, to: pos, insert: text })
    }
  }
  return changes
}

export function CodeMirrorEditor({
  docKey,
  value,
  language,
  wordWrap,
  readOnly,
  onChange,
  onCursorChange,
  onUndo,
  onRedo,
  onFormat,
  completionSource,
  flashRange,
  jumpToLine,
  errorLine,
}: CodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const mountedDocKeyRef = useRef<string>(docKey)
  const flashTimerRef = useRef<number | null>(null)

  // Keep latest callbacks in refs so CM6 listeners stay stable across renders.
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onCursorChangeRef = useRef(onCursorChange)
  onCursorChangeRef.current = onCursorChange
  const onUndoRef = useRef(onUndo)
  onUndoRef.current = onUndo
  const onRedoRef = useRef(onRedo)
  onRedoRef.current = onRedo
  const onFormatRef = useRef(onFormat)
  onFormatRef.current = onFormat
  const completionSourceRef = useRef(completionSource)
  completionSourceRef.current = completionSource

  const langCompartment = useRef(new Compartment())
  const wrapCompartment = useRef(new Compartment())
  const readOnlyCompartment = useRef(new Compartment())

  const buildExtensions = useRef(
    (lang: 'jsx' | 'vue', wrap: boolean, ro: boolean): Extension[] => [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      bracketMatching(),
      closeBrackets(),
      indentOnInput(),
      highlightSelectionMatches(),
      search({ top: true }),
      autocompletion({
        override: [(ctx) => completionSourceRef.current?.(ctx) ?? null],
        icons: false,
        maxRenderedOptions: 8,
      }),
      syntaxHighlighting(chalkHighlightStyle),
      tooltipBaseTheme,
      tooltips({ parent: document.body }),
      flashField,
      errorLineField,
      langCompartment.current.of(languageExtension(lang)),
      wrapCompartment.current.of(wrap ? EditorView.lineWrapping : []),
      readOnlyCompartment.current.of(EditorState.readOnly.of(ro)),
      keymap.of([
        // Unified undo/redo routed to Y.UndoManager (no local CM6 history stack).
        {
          key: 'Mod-z',
          preventDefault: true,
          run: () => {
            onUndoRef.current?.()
            return true
          },
        },
        {
          key: 'Mod-Shift-z',
          preventDefault: true,
          run: () => {
            onRedoRef.current?.()
            return true
          },
        },
        {
          key: 'Mod-y',
          preventDefault: true,
          run: () => {
            onRedoRef.current?.()
            return true
          },
        },
        {
          key: 'Shift-Alt-f',
          preventDefault: true,
          run: () => {
            onFormatRef.current?.()
            return true
          },
        },
        ...closeBracketsKeymap,
        ...completionKeymap,
        ...searchKeymap,
        ...defaultKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
        const isRemote = update.transactions.some((tr) => tr.annotation(remoteSyncAnnotation))
        if (update.docChanged && !isRemote) {
          onChangeRef.current(update.state.doc.toString())
        }
        if (update.selectionSet && !isRemote) {
          onCursorChangeRef.current?.(update.state.selection.main.head)
        }
      }),
    ],
  )

  // Mount EditorView once.
  useEffect(() => {
    const parent = hostRef.current
    if (!parent) return
    mountedDocKeyRef.current = docKey
    const state = EditorState.create({
      doc: value,
      extensions: buildExtensions.current(language, wordWrap, readOnly),
    })
    const view = new EditorView({ state, parent })
    viewRef.current = view
    return () => {
      if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current)
      view.destroy()
      viewRef.current = null
    }
    // Initial mount only; subsequent updates are synchronized via dedicated effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Reset EditorState cleanly when switching to a different state (`docKey`).
  useEffect(() => {
    const view = viewRef.current
    if (!view || mountedDocKeyRef.current === docKey) return
    mountedDocKeyRef.current = docKey
    view.setState(
      EditorState.create({
        doc: value,
        extensions: buildExtensions.current(language, wordWrap, readOnly),
      }),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey])

  // Cursor-preserving external sync within the same state.
  useEffect(() => {
    const view = viewRef.current
    if (!view || mountedDocKeyRef.current !== docKey) return
    const current = view.state.doc.toString()
    if (current === value) return
    const changes = diffToChanges(current, value)
    if (changes.length === 0) return
    view.dispatch({
      changes,
      annotations: remoteSyncAnnotation.of(true),
    })
  }, [docKey, value])

  // Reconfigure language, wordWrap, and readOnly compartments dynamically.
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: langCompartment.current.reconfigure(languageExtension(language)),
    })
  }, [language])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: wrapCompartment.current.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    })
  }, [wordWrap])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: readOnlyCompartment.current.reconfigure(EditorState.readOnly.of(readOnly)),
    })
  }, [readOnly])

  // Error-line subtle tint.
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: setErrorLineEffect.of(errorLine ?? null),
    })
  }, [errorLine, docKey])

  // Canvas → Code selection flash + centered scroll.
  useEffect(() => {
    const view = viewRef.current
    if (!view || !flashRange) return
    const docLen = view.state.doc.length
    const from = Math.max(0, Math.min(flashRange.from, docLen))
    const to = Math.max(from, Math.min(flashRange.to, docLen))
    const fromLine = view.state.doc.lineAt(from).number
    const toLine = view.state.doc.lineAt(to).number

    view.dispatch({
      effects: [
        setFlashLinesEffect.of({ fromLine, toLine }),
        EditorView.scrollIntoView(EditorSelection.range(from, to), { y: 'center' }),
      ],
    })
    if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current)
    flashTimerRef.current = window.setTimeout(() => {
      flashTimerRef.current = null
      viewRef.current?.dispatch({ effects: setFlashLinesEffect.of(null) })
    }, 680)
  }, [flashRange])

  // Clickable error bar → jump cursor & center on line.
  useEffect(() => {
    const view = viewRef.current
    if (!view || !jumpToLine) return
    const lineNum = Math.max(1, Math.min(jumpToLine.line, view.state.doc.lines))
    const line = view.state.doc.line(lineNum)
    view.dispatch({
      selection: EditorSelection.cursor(line.from),
      effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
    })
    view.focus()
  }, [jumpToLine])

  return <div ref={hostRef} className={s.host} />
}
