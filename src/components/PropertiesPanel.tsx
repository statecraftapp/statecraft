import React, { useMemo, useEffect, useState } from "react";
import { useParams } from "@tanstack/react-router";
import { useQuery, useMutation } from "../../server/runtime/react";
import { api } from "../../backend/_generated/api";
import type { Id } from "../../backend/_generated/dataModel";
import { useProject } from "../store/ProjectContext";
import { useDesignSystem } from "../store/DesignSystemContext";
import {
  getElementInfo as reactGetElementInfo,
  updateElementProp as reactUpdateElementProp,
  updateElementClassName as reactUpdateElementClassName,
  getStyleObjectEntries as reactGetStyleObjectEntries,
  updateStyleObjectProperty as reactUpdateStyleObjectProperty,
  getElementIdForPid as reactGetElementIdForPid,
  getOutermostPid as reactGetOutermostPid,
  applyTextStyle as reactApplyTextStyle,
  parseSnippetOpening as reactParseSnippetOpening,
} from "../utils/astUtils";
import {
  getElementInfo as vueGetElementInfo,
  updateElementProp as vueUpdateElementProp,
  updateElementClassName as vueUpdateElementClassName,
  getStyleObjectEntries as vueGetStyleObjectEntries,
  updateStyleObjectProperty as vueUpdateStyleObjectProperty,
  getElementIdForPid as vueGetElementIdForPid,
  getOutermostPid as vueGetOutermostPid,
  applyTextStyle as vueApplyTextStyle,
  parseVueSnippetOpening as vueParseSnippetOpening,
} from "../utils/vueAstUtils";
import {
  isTextTag,
  classTokensOf,
  matchTextStyle,
  parseTextStyles,
  textStyleGovernance,
  textStyleProblem,
  textStyleProblemMessage,
  resolveTextStyles,
  textStyleRootTags,
  type TextStyleProblem,
} from "../utils/textRoles";
import { findFrameSource } from "../utils/frameSource";
import { useParseError } from "../utils/parseErrorStore";
import { ParseErrorNotice } from "./ParseErrorNotice";
import {
  PropSchema,
  ColorToken,
  LengthToken,
  DesignSystemTokens,
} from "../types/designSystem";
import { useCanvasPorts } from "../bridge/parentBridge";
import { useFrameStyle, useFrameStyleProbe } from "../bridge/useFrameStyleBridge";
import {
  CSS_PROPERTY_GROUPS,
  CssPropertyDef,
  CssTokenKind,
  cssColorToHex,
  unquoteStyleValueSource,
} from "../utils/cssProperties";
import {
  BASELINE_PROBE,
  PANEL_CSS_NAMES,
  classSetsByToken,
  classStyleEntries,
  diffAgainstBaseline,
  looksLikeTailwind,
  parseClassName,
  probeListFor,
} from "../utils/tailwind/classStyles";
import {
  candidatesForStyleKey,
  isWritableAsClass,
} from "../utils/tailwind/utilitySlots";
import { applyUtilityEdit } from "../utils/tailwind/applyUtility";
import {
  SpacingBox,
  isCssSpacingDef,
  isAbsorbedSpacingSchema,
} from "./SpacingBoxEditor";
import { SizeRow, isSizingDef } from "./SizeRow";
import { LengthInput } from "./LengthInput";
import { COLORS as STICKY_COLORS } from "../utils/stickyNoteColors";
import { runtimeConfig } from "../lib/runtimeConfig";
import { isMacPlatform, modKey } from "../lib/platformKeys";
import type { StickyNote } from "../types";
import type { DesignSystemAdapter, ComponentDefinition } from "../types/designSystem";
import { SectionHeader } from "./inspector/SectionHeader";
import {
  Badge,
  Button,
  Checkbox,
  Heading,
  Input,
  MenuItem,
  Row,
  Select,
  Stack,
  Text,
  TextLink,
} from "../ui";
import {
  Anchor,
  AnchoredPanel,
  BreakpointTabs,
  ChipRow,
  ColorSwatch,
  ColorWell,
  ElementChip,
  IconToggleGroup,
  InlineChip,
  InspectorHeader,
  InspectorInput,
  InspectorPanel,
  LinkedItem,
  OptionChips,
  PickerTrigger,
  PropertyGroup,
  PropertyRow,
  TokenChip,
  ToggleIconButton,
} from "../ui/Inspector/Inspector";

// Per-adapter tagName → component index for O(1) prop-schema lookup (issue
// #158). Keyed on the adapter object (stable per DS load) via a WeakMap so it's
// rebuilt only when the adapter changes and GC'd when it's replaced. Only
// components that declare props are indexed; first occurrence of a tagName wins,
// matching the original linear `.find(c => c.tagName === t && c.props.length)`.
const componentTagIndexCache = new WeakMap<
  DesignSystemAdapter,
  Map<string, ComponentDefinition>
>();
/**
 * A Vue template addresses the same component either way: `<VBtn>` and
 * `<v-btn>` both resolve to a component registered as `VBtn`. An index keyed
 * only on the declared spelling therefore misses whichever spelling the author
 * didn't use, and the element falls through to the generic fallback with no
 * schema at all. Normalising to lowercase-no-hyphens collapses both spellings
 * onto one key without needing to know which direction to convert.
 */
const normalizeTagKey = (tagName: string): string =>
  tagName.replace(/-/g, "").toLowerCase();

function getComponentsByTagIndex(
  adapter: DesignSystemAdapter,
): Map<string, ComponentDefinition> {
  let index = componentTagIndexCache.get(adapter);
  if (!index) {
    index = new Map<string, ComponentDefinition>();
    for (const c of adapter.components) {
      if (c.props.length === 0) continue;
      // Exact spelling first, so a design system that declares both `VBtn` and
      // `v-btn` as distinct components still resolves each to itself.
      if (!index.has(c.tagName)) index.set(c.tagName, c);
      const key = normalizeTagKey(c.tagName);
      if (!index.has(key)) index.set(key, c);
    }
    componentTagIndexCache.set(adapter, index);
  }
  return index;
}

// Maps a CssTokenKind to its matching list on `DesignSystemTokens`. Omits
// `color` (handled separately via colorTokens prop) and categories that have
// no length-like editor today (every listed kind returns a LengthToken[]).
const TOKEN_KIND_TO_CATEGORY: Partial<
  Record<CssTokenKind, keyof DesignSystemTokens>
> = {
  spacing: "spacing",
  radii: "radii",
  fontFamily: "fontFamilies",
  fontSize: "fontSizes",
  fontWeight: "fontWeights",
  lineHeight: "lineHeights",
  letterSpacing: "letterSpacing",
  shadow: "shadows",
  borderWidth: "borderWidths",
  breakpoint: "breakpoints",
  zIndex: "zIndex",
  opacity: "opacity",
  duration: "durations",
  easing: "easings",
};

function lengthTokensForKind(
  kind: CssTokenKind | undefined,
  tokens: DesignSystemTokens | undefined,
): LengthToken[] {
  if (!kind || !tokens) return [];
  const category = TOKEN_KIND_TO_CATEGORY[kind];
  if (!category) return [];
  const list = tokens[category];
  // `colors` / `colorsDark` are ColorToken[] — excluded from the map above,
  // so by construction the result here is LengthToken[].
  return (list as LengthToken[] | undefined) ?? [];
}

import {
  parseBreakpointObject,
  serializeBreakpointObject,
  type BreakpointEntry,
  type BreakpointValueType,
} from "../utils/responsiveProps";
import {
  ArrowRightIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  AlignLeftIcon,
  AlignCenterHorizontallyIcon,
  AlignRightIcon,
  AlignTopIcon,
  AlignCenterVerticallyIcon,
  AlignBottomIcon,
  SpaceBetweenHorizontallyIcon,
  SpaceEvenlyHorizontallyIcon,
  SpaceBetweenVerticallyIcon,
  SpaceEvenlyVerticallyIcon,
  StretchHorizontallyIcon,
  StretchVerticallyIcon,
  TextAlignLeftIcon,
  TextAlignCenterIcon,
  TextAlignRightIcon,
  WidthIcon,
  HeightIcon,
  MarginIcon,
  PaddingIcon,
  Half2Icon,
  TransparencyGridIcon,
  LetterCaseCapitalizeIcon,
  Crosshair2Icon,
  } from "@radix-ui/react-icons";

// Built-in icon registry — adapters reference these by key string
const iconRegistry: Record<string, React.ReactNode> = {
  "arrow-right": <ArrowRightIcon />,
  "arrow-down": <ArrowDownIcon />,
  "arrow-left": <ArrowLeftIcon />,
  "arrow-up": <ArrowUpIcon />,
  "align-left": <AlignLeftIcon />,
  "align-center-h": <AlignCenterHorizontallyIcon />,
  "align-right": <AlignRightIcon />,
  "align-top": <AlignTopIcon />,
  "align-center-v": <AlignCenterVerticallyIcon />,
  "align-bottom": <AlignBottomIcon />,
  "space-between-h": <SpaceBetweenHorizontallyIcon />,
  "space-evenly-h": <SpaceEvenlyHorizontallyIcon />,
  "space-between-v": <SpaceBetweenVerticallyIcon />,
  "space-evenly-v": <SpaceEvenlyVerticallyIcon />,
  "stretch-h": <StretchHorizontallyIcon />,
  "stretch-v": <StretchVerticallyIcon />,
  "text-align-left": <TextAlignLeftIcon />,
  "text-align-center": <TextAlignCenterIcon />,
  "text-align-right": <TextAlignRightIcon />,
  width: <WidthIcon />,
  height: <HeightIcon />,
  margin: <MarginIcon />,
  padding: <PaddingIcon />,
  radius: <Half2Icon />,
  gap: <TransparencyGridIcon />,
  text: <LetterCaseCapitalizeIcon />,
};

interface IconToggleOption {
  value: string;
  icon: React.ReactNode;
  title?: string;
}

export const PropertiesPanel: React.FC<{
  /** Optional action rendered inside the element header, beneath the element
      name — used by the inspector for its "Ask for changes" button. */
  headerAction?: React.ReactNode;
  /** Pan + zoom the canvas onto an element inside a frame. Posted over the
      command port — the element itself is unreachable from this document. */
  centerOnElement?: (stateId: string, pid: string, targetScale?: number) => void;
}> = ({ headerAction, centerOnElement }) => {
  const {
    projects,
    activeProjectId,
    activeStateId,
    activeElementId,
    selectedElementIds,
    setActiveElementId,
    updateStateCode,
    selectedTransitionId,
    setSelectedTransitionId,
    updateTransition,
    removeTransition,
    addTransition,
    attachTransitionToElement,
    pickElementForTransitionId,
    setPickElementForTransitionId,
    pickStateForTransitionId,
    setPickStateForTransitionId,
    setActiveStateId,
    selectedStickyNoteId,
    setSelectedStickyNoteId,
    updateStickyNote,
    removeStickyNote,
    updateProject,
  } = useProject();
  const { activeAdapter } = useDesignSystem();
  const parseError = useParseError(activeStateId);

  // Workspace-wide Group / Flex Group component defaults (a project inherits
  // these when it hasn't set its own override). Read/written here so the
  // FrameAppearancePanel pickers can offer "Set as workspace default".
  const { workspaceId } = useParams({ strict: false }) as {
    workspaceId?: string;
  };
  const workspaceGroupDefaults = useQuery(
    api.workspaces.getGroupDefaults,
    workspaceId ? { workspaceId: workspaceId as Id<"workspaces"> } : "skip",
  );
  const setWorkspaceGroupDefaults = useMutation(
    api.workspaces.setGroupDefaults,
  );

  const project = projects.find((b) => b.id === activeProjectId);
  // Resolves against states OR canvasElements — floating draft elements
  // get the same Properties UI as state frames.
  const activeFrame = findFrameSource(project, activeStateId);

  // Framework-dispatched AST utilities. Single framework per project, so a
  // transition's fromState shares this same dispatch. Vue's
  // getStyleObjectEntries/updateStyleObjectProperty target the
  // `:style="{ ... }"` v-bind directive (Vue's analog of React's
  // `style={{...}}`). Both have the same object-literal shape, so the panel's
  // CSS editors work unchanged.
  const framework = project?.framework ?? "react";
  const getElementInfo =
    framework === "vue" ? vueGetElementInfo : reactGetElementInfo;
  const updateElementProp =
    framework === "vue" ? vueUpdateElementProp : reactUpdateElementProp;
  const updateElementClassName =
    framework === "vue" ? vueUpdateElementClassName : reactUpdateElementClassName;
  const getStyleObjectEntries =
    framework === "vue" ? vueGetStyleObjectEntries : reactGetStyleObjectEntries;
  const updateStyleObjectProperty =
    framework === "vue"
      ? vueUpdateStyleObjectProperty
      : reactUpdateStyleObjectProperty;
  const applyTextStyle =
    framework === "vue" ? vueApplyTextStyle : reactApplyTextStyle;
  const parseSnippetOpening =
    framework === "vue" ? vueParseSnippetOpening : reactParseSnippetOpening;

  // Effective text styles for the inspector's Text-style switcher: the design
  // system's declared `typography:` list, or plain-HTML roles when it declares
  // none. Both the dropdown options and its current-selection highlight read
  // from this single source.
  //
  // Memoised, and placed above the early returns so the hook order stays stable:
  // each snippet is parsed with Babel / @vue/compiler-dom, and this block used to
  // run in the render body, which re-runs on every drag, resize and selection.
  const textStyles = useMemo(
    () => parseTextStyles(resolveTextStyles(activeAdapter), parseSnippetOpening),
    [activeAdapter, parseSnippetOpening],
  );
  // What the declared styles own between them: the class tokens, the inline-style
  // properties and the prop names a switch may clear, and the tags that count as
  // already wearing the scale.
  const textStyleGov = useMemo(
    () => textStyleGovernance(textStyles),
    [textStyles],
  );
  const textStyleTags = useMemo(() => textStyleRootTags(textStyles), [textStyles]);

  // A style the panel accepted but `applyTextStyle` then refused — the element
  // vanished, or its source stopped parsing. Everything predictable is caught
  // before the click by `textStyleProblem`; this is the residue.
  const [textStyleError, setTextStyleError] = useState<string | null>(null);
  useEffect(() => {
    setTextStyleError(null);
  }, [activeElementId, activeStateId]);

  // Parse the current AST to find the selected element's info
  const elementInfo = useMemo(() => {
    if (!activeFrame || !activeFrame.code || !activeElementId) return null;
    return getElementInfo(activeFrame.code, activeElementId, activeFrame.id);
  }, [activeFrame, activeElementId, getElementInfo]);

  // Computed CSS for the selected element: a design-system component's
  // internal padding, a value that came from a stylesheet rather than an inline
  // style, and so on. It lets a field show how the element really looks instead
  // of an empty placeholder.
  //
  // This has to be asked for over the bridge. The element lives inside a state
  // frame's cross-origin iframe, so there is no node here to call
  // `getComputedStyle` on. An earlier `useSelectedElementNode` queried the
  // editor's own `document` for `[data-state-id] [data-element-id]`, attributes
  // only the canvas bundle renders, so it returned `null` unconditionally and
  // left this map permanently empty.
  const canvasPorts = useCanvasPorts();

  // The element's literal class list. `type: "string"` excludes
  // `className={cn(...)}` and template literals, since we describe what the
  // source says and there is nothing static to read out of an expression.
  // `bound` excludes Vue's `:class="..."` for the same reason.
  //
  // The attribute is spelled differently per framework, so read both keys.
  // Reading only `className` left every class-driven affordance below inert on
  // Vue frames (the source-class chips, the "Other classes" strip, and the
  // write-a-utility-class path in `handleCssChange`): the key never existed, so
  // `elementClassName` was permanently "".
  //
  // `bound` exists only on the Vue entry shape, because JSX has one syntax for
  // a prop and so React has no such distinction to record. Hence the widened
  // read rather than a field on both.
  const classNameProp: {
    value: unknown;
    type: "string" | "number" | "boolean" | "expression";
    bound?: boolean;
  } | undefined =
    framework === "vue"
      ? elementInfo?.props?.class
      : elementInfo?.props?.className;
  const elementClassName =
    classNameProp && classNameProp.type === "string" && !classNameProp.bound
      ? String(classNameProp.value)
      : "";
  const parsedClasses = useMemo(
    () => parseClassName(elementClassName),
    [elementClassName],
  );
  const probeClasses = useMemo(
    () => probeListFor(parsedClasses.base),
    [parsedClasses],
  );

  const frameStyle = useFrameStyle({
    ports: canvasPorts,
    // Use `activeStateId` rather than `activeFrame.id`. The canvas registers
    // each frame under its state id, and that's the key `getStateFrame` uses.
    stateId: activeStateId,
    elementId: activeElementId,
    properties: PANEL_CSS_NAMES,
    probeClasses,
    // Re-read after an edit: the code change is what moved the computed value.
    revision: activeFrame?.code,
  });
  const computedValues = frameStyle.computed;

  // Only treat class names as Tailwind when the frame's own stylesheet says so
  // (see `looksLikeTailwind`). Everything downstream is gated on this, so a
  // project whose `className`s are hand-written CSS classes (`btn`, `eyebrow`,
  // `text-muted`) behaves exactly as it did before.
  const isTailwindFrame = useMemo(
    () => looksLikeTailwind(frameStyle.probed),
    [frameStyle.probed],
  );

  // What each class on this element declares, measured in the frame.
  const classEntries = useMemo(
    () =>
      isTailwindFrame
        ? classStyleEntries(
            parsedClasses.base,
            frameStyle.probed,
            frameStyle.probed[BASELINE_PROBE],
          )
        : {},
    [isTailwindFrame, parsedClasses, frameStyle.probed],
  );

  // Per-class view of the same measurements. The write path needs to know not
  // just which class holds a property but whether that class also sets others.
  const currentClassSets = useMemo(
    () =>
      isTailwindFrame
        ? classSetsByToken(
            parsedClasses.base,
            frameStyle.probed,
            frameStyle.probed[BASELINE_PROBE],
          )
        : {},
    [isTailwindFrame, parsedClasses, frameStyle.probed],
  );

  // One-shot probe, for measuring candidate classes at the moment of an edit
  // rather than keeping a catalog of every utility warm for every frame.
  const probeFrame = useFrameStyleProbe(canvasPorts);

  // Parse the element's inline-style object so we can distinguish declared
  // overrides from inherited/computed values. null = style is a non-literal
  // expression we can't edit safely (e.g., `:style="myRef"` on Vue, or
  // `style={dynamicExpr}` on React).
  const styleEntries = useMemo(() => {
    if (!activeFrame?.code || !activeElementId)
      return {} as Record<string, string>;
    return getStyleObjectEntries(
      activeFrame.code,
      activeElementId,
      activeFrame.id,
    );
  }, [activeFrame, activeElementId, getStyleObjectEntries]);

  // What the panel treats as "declared" for this element: class-declared values
  // underneath, inline-style values on top. That ordering comes from CSS: an
  // inline style overrides a class, so showing the class value would show
  // something the user isn't seeing on screen.
  //
  // Class values are raw computed strings (`1.875rem`); inline values are JS
  // source (`"1.875rem"`, quotes included). Both flow through
  // `unquoteStyleValueSource`, which returns unquoted input untouched, so the
  // existing rows consume the merged map with no change.
  const declaredEntries = useMemo(() => {
    if (styleEntries === null) return null;
    const merged: Record<string, string> = {};
    for (const [styleKey, entry] of Object.entries(classEntries)) {
      merged[styleKey] = entry.value;
    }
    return { ...merged, ...styleEntries };
  }, [classEntries, styleEntries]);

  // Transition-mode takes precedence over element-mode. Kept below the hooks
  // above so the hook order stays stable when selection toggles between a
  // transition and an element.
  if (selectedTransitionId && project) {
    const t = project.transitions.find((x) => x.id === selectedTransitionId);
    if (t) {
      const fromState = project.states.find((s) => s.id === t.fromStateId);
      const fromCode = fromState?.code ?? "";
      const isVue = framework === "vue";
      const getOutermostPidFn = isVue
        ? vueGetOutermostPid
        : reactGetOutermostPid;
      const getIdForPidFn = isVue
        ? vueGetElementIdForPid
        : reactGetElementIdForPid;
      const effectivePid =
        t.fromElementPid ??
        (fromCode ? getOutermostPidFn(fromCode) : null) ??
        null;
      const elementInfoForPid = effectivePid
        ? (() => {
            const elId = getIdForPidFn(fromCode, effectivePid, t.fromStateId);
            return elId ? getElementInfo(fromCode, elId, t.fromStateId) : null;
          })()
        : null;
      const jumpToSourceElement = () => {
        if (!effectivePid || !fromState) return;
        setActiveStateId(t.fromStateId);
        const elId = getIdForPidFn(fromCode, effectivePid, t.fromStateId);
        if (elId) setActiveElementId(elId);
        // The element lives inside the canvas iframe, then inside the state's
        // own frame iframe, so it is unreachable from this document. The canvas
        // resolves the pid and moves itself (issue #242).
        centerOnElement?.(t.fromStateId, effectivePid, 1);
      };
      return (
        <TransitionEditorPanel
          label={t.label}
          fromStateId={t.fromStateId}
          toStateId={t.toStateId}
          sourceElementName={elementInfoForPid?.name ?? null}
          states={project.states}
          pickingSource={pickElementForTransitionId === t.id}
          pickingTarget={pickStateForTransitionId === t.id}
          onClose={() => setSelectedTransitionId(null)}
          onUpdateLabel={(v) => updateTransition(t.id, { label: v })}
          onUpdateToStateId={(v) => updateTransition(t.id, { toStateId: v })}
          onJumpToSource={jumpToSourceElement}
          onStartPickSource={() => {
            setActiveStateId(t.fromStateId);
            setPickElementForTransitionId(t.id);
          }}
          onCancelPickSource={() => setPickElementForTransitionId(null)}
          onStartPickTarget={() => setPickStateForTransitionId(t.id)}
          onCancelPickTarget={() => setPickStateForTransitionId(null)}
          onDelete={() => {
            removeTransition(t.id);
            setSelectedTransitionId(null);
          }}
        />
      );
    }
  }

  if (selectedStickyNoteId && project) {
    const note = project.stickyNotes?.find(
      (n) => n.id === selectedStickyNoteId,
    );
    if (note) {
      return (
        <StickyNoteEditorPanel
          note={note}
          onSetColor={(c) => updateStickyNote(note.id, { color: c })}
          onToggleSignature={(on) =>
            updateStickyNote(note.id, { showSignature: on })
          }
          onDelete={() => {
            removeStickyNote(note.id);
            setSelectedStickyNoteId(null);
          }}
          onClose={() => setSelectedStickyNoteId(null)}
        />
      );
    }
  }

  if (!activeElementId) {
    // Components a designer might wrap a selection in. Prefer layout/container
    // categories; if the DS doesn't tag any, offer the full catalog so the
    // picker is never empty.
    const containerRe =
      /container|layout|stack|flex|grid|box|row|column|group|wrapper/i;
    const layoutComponents = activeAdapter.components.filter((c) =>
      containerRe.test(c.category),
    );
    const componentOptions = (
      layoutComponents.length > 0 ? layoutComponents : activeAdapter.components
    ).map((c) => ({ label: c.label, tagName: c.tagName }));
    // Text/typography components for the Text tool. Prefer text-ish categories;
    // fall back to the full catalog so the picker is never empty.
    const textRe = /text|type|typography|heading|title|label|paragraph|prose/i;
    const textComponents = activeAdapter.components.filter((c) =>
      textRe.test(c.category) || textRe.test(c.label),
    );
    const textComponentOptions = (
      textComponents.length > 0 ? textComponents : activeAdapter.components
    ).map((c) => ({ label: c.label, tagName: c.tagName }));
    return (
      <FrameAppearancePanel
        frameBorderColor={project?.frameBorderColor ?? ""}
        onChangeBorderColor={(v) =>
          project && updateProject({ frameBorderColor: v })
        }
        frameBackground={project?.frameBackground ?? ""}
        onChangeBackground={(v) =>
          project && updateProject({ frameBackground: v })
        }
        colorTokens={activeAdapter.tokens?.colors ?? []}
        disabled={!project}
        componentOptions={componentOptions}
        textComponentOptions={textComponentOptions}
        groupComponent={project?.groupComponent ?? ""}
        flexGroupComponent={project?.flexGroupComponent ?? ""}
        textComponent={project?.textComponent ?? ""}
        onChangeGroupComponent={(v) =>
          project && updateProject({ groupComponent: v })
        }
        onChangeFlexGroupComponent={(v) =>
          project && updateProject({ flexGroupComponent: v })
        }
        onChangeTextComponent={(v) =>
          project && updateProject({ textComponent: v })
        }
        workspaceGroupDefault={workspaceGroupDefaults?.groupComponent ?? null}
        workspaceFlexGroupDefault={
          workspaceGroupDefaults?.flexGroupComponent ?? null
        }
        workspaceTextDefault={workspaceGroupDefaults?.textComponent ?? null}
        onSetWorkspaceGroupDefault={
          workspaceId
            ? (v) =>
                setWorkspaceGroupDefaults({
                  workspaceId: workspaceId as Id<"workspaces">,
                  groupComponent: v,
                })
            : undefined
        }
        onSetWorkspaceFlexGroupDefault={
          workspaceId
            ? (v) =>
                setWorkspaceGroupDefaults({
                  workspaceId: workspaceId as Id<"workspaces">,
                  flexGroupComponent: v,
                })
            : undefined
        }
        onSetWorkspaceTextDefault={
          workspaceId
            ? (v) =>
                setWorkspaceGroupDefaults({
                  workspaceId: workspaceId as Id<"workspaces">,
                  textComponent: v,
                })
            : undefined
        }
      />
    );
  }

  if (selectedElementIds.length > 1) {
    return (
      <InspectorPanel>
        <Stack padding={4}>
          <Text as="div" size="base" tone="secondary">
            {selectedElementIds.length} elements selected. Select a single element
            to edit its properties.
          </Text>
        </Stack>
      </InspectorPanel>
    );
  }

  if (!activeFrame || !activeFrame.code) {
    // Clear selection if state goes away
    setTimeout(() => setActiveElementId(null), 0);
    return <InspectorPanel />;
  }

  if (!elementInfo) {
    // Parse failures also make getElementInfo return null. Show the syntax
    // error instead of "Element Not Found" so the user knows the element
    // didn't vanish, the code just doesn't parse right now.
    if (parseError) {
      return (
        <InspectorPanel>
          <Stack padding={4}>
            <ParseErrorNotice
              error={parseError}
              preamble="Fix the syntax error to edit this element's properties."
            />
          </Stack>
        </InspectorPanel>
      );
    }
    // Element no longer exists in AST
    return (
      <InspectorPanel>
        <InspectorHeader
          title={<Heading level={3}>Element Not Found</Heading>}
          onClose={() => setActiveElementId(null)}
        />
        <Stack padding={4}>
          <Text as="p" size="base" tone="secondary">
            The selected element was removed or altered in the code editor.
          </Text>
        </Stack>
      </InspectorPanel>
    );
  }

  const { name, props } = elementInfo;

  const elementClassTokens = classTokensOf(elementClassName);
  // Which style the element is currently wearing, or "" for the neutral
  // "Custom…" option. Class tokens and inline-style properties are both matched
  // as subsets, so a Tailwind element carrying its colour in the same attribute
  // as its type, or an element carrying its own padding beside the scale's
  // font-size, still reports its style; see `matchTextStyle`.
  const currentStyleId = matchTextStyle(textStyles, {
    tagName: name,
    classTokens: elementClassTokens,
    styleProps: styleEntries,
    props,
  });
  // A `className={cn(…)}` / `:class` list has no token list to edit, and a
  // non-literal `style` has no object to merge into. Both are per-element facts;
  // whether they actually block a given style is per-style, because a DS can
  // declare a class-based scale and a prop-based one side by side.
  const classListIsExpression =
    !!classNameProp && (classNameProp.bound || classNameProp.type === "expression");
  const styleIsExpression = styleEntries === null;
  const blockedStyles = new Map<string, TextStyleProblem>();
  for (const s of textStyles) {
    const problem = textStyleProblem(s, {
      classListIsExpression,
      styleIsExpression,
    });
    if (problem) blockedStyles.set(s.id, problem);
  }
  // What to say under the switcher. Only when *every* style is blocked, because
  // a note under a dropdown that still offers working options reads as a claim
  // about the dropdown. When only some are blocked, the dimmed rows and their
  // tooltips carry it instead.
  const blockedNote = (() => {
    if (textStyleError) return textStyleError;
    if (blockedStyles.size === 0) return null;
    if (blockedStyles.size < textStyles.length) return null;
    const problems = new Set(blockedStyles.values());
    if (problems.size !== 1) return "No text style can be applied to this element.";
    return textStyleProblemMessage([...problems][0]);
  })();

  const handlePropChange = (
    propName: string,
    value: string,
    type: "string" | "expression" | "boolean" | "number",
  ) => {
    // Cast boolean types properly if typed into text input simply
    let finalValue: any = value;
    const finalType = type;

    if (type === "boolean") {
      finalValue =
        value === "true" ||
        value === "true" /* actually handled by equality above */ ||
        value.toLowerCase() === "true";
    } else if (type === "number") {
      finalValue = Number(value);
      if (isNaN(finalValue)) return; // Ignore invalid numbers
    }

    const newCode = updateElementProp(
      activeFrame.code!,
      activeElementId,
      activeFrame.id,
      propName,
      finalValue,
      finalType,
    );
    if (newCode) {
      updateStateCode(activeStateId, newCode);
    }
  };

  const handlePropClear = (propName: string) => {
    if (!activeFrame?.code || !activeElementId) return;
    const newCode = updateElementProp(
      activeFrame.code,
      activeElementId,
      activeFrame.id,
      propName,
      null,
      "string",
    );
    if (newCode) updateStateCode(activeStateId, newCode);
  };

  // Re-style a text element to a declared text style. For plain-HTML roles this
  // swaps just the tag (<p> → <h1>); for a design-system typography style it
  // swaps the tag + props (<Text size="3"> → <Heading size="7">). The element's
  // text and identity (data-pid) are preserved by `applyTextStyle`.
  const handleTextStyleChange = (styleId: string) => {
    if (!activeFrame?.code || !activeElementId) return;
    const style = textStyles.find((s) => s.id === styleId);
    if (!style) return;
    setTextStyleError(null);
    const problem = blockedStyles.get(styleId);
    if (problem || !style.opening) {
      setTextStyleError(textStyleProblemMessage(problem ?? "unparsed"));
      return;
    }
    const newCode = applyTextStyle(
      activeFrame.code,
      activeElementId,
      activeFrame.id,
      style.opening,
      textStyleGov,
    );
    // null is a refusal; an unchanged string is a no-op (the element already
    // wears the style). Only the first is worth reporting.
    if (newCode === null) {
      setTextStyleError(
        "This text style could not be applied to this element.",
      );
      return;
    }
    if (newCode !== activeFrame.code) updateStateCode(activeStateId, newCode);
  };

  const writeInlineStyle = (styleKey: string, value: string) => {
    if (!activeFrame?.code || !activeElementId) return;
    const next = value === "" ? null : value;
    const newCode = updateStyleObjectProperty(
      activeFrame.code,
      activeElementId,
      activeFrame.id,
      styleKey,
      next,
    );
    if (newCode) updateStateCode(activeStateId, newCode);
  };

  /**
   * Write a property edit back to the source.
   *
   * On a Tailwind frame, an edit to a property a class currently declares goes
   * back as a class, so the element keeps the styling system it was authored in.
   * Everything else, including every case where a clean class edit is not
   * available, writes an inline style as before.
   *
   * The class is measured rather than looked up: the candidate classes for
   * this property are probed in the live frame and we take one observed to
   * produce the wanted value. That measurement is why this is async.
   */
  const handleCssChange = (styleKey: string, value: string) => {
    if (!activeFrame?.code || !activeElementId) return;

    const inlineOwns = styleEntries?.[styleKey] !== undefined;
    const classOwns = classEntries[styleKey] !== undefined;
    const shouldTryClass =
      isTailwindFrame &&
      !inlineOwns &&
      (classOwns || elementClassName.trim() !== "") &&
      isWritableAsClass(styleKey) &&
      updateElementClassName !== undefined;

    if (!shouldTryClass) {
      writeInlineStyle(styleKey, value);
      return;
    }

    void (async () => {
      const written = await writeUtilityClass(styleKey, value);
      // Declined: no measured class produces this value, or the token holding
      // the property also sets others. Fall back to inline, which is visible in
      // the panel (the class chip disappears) and always works.
      if (!written) writeInlineStyle(styleKey, value);
    })();
  };

  /** Returns true when the edit was committed as a class change. */
  const writeUtilityClass = async (
    styleKey: string,
    value: string,
  ): Promise<boolean> => {
    if (!activeFrame?.code || !activeElementId || !activeStateId) return false;
    const candidates = candidatesForStyleKey(styleKey);
    if (candidates.length === 0) return false;

    // Measure the candidates in this frame, plus a baseline to diff against.
    // This is the same technique the read path uses, so a class only counts as
    // setting a property when the browser agrees it does.
    const reading = await probeFrame({
      stateId: activeStateId,
      properties: PANEL_CSS_NAMES,
      probeClasses: [BASELINE_PROBE, ...candidates],
    });
    const baseline = reading.probed[BASELINE_PROBE];
    if (!baseline) return false;

    const resolved = candidates
      .map((className) => ({
        className,
        sets: diffAgainstBaseline(reading.probed[className], baseline),
      }))
      .filter((c) => c.sets[styleKey] !== undefined);

    const nextClassName = applyUtilityEdit(
      { styleKey, value: value === "" ? null : value },
      {
        className: elementClassName,
        resolved,
        current: currentClassSets,
      },
    );
    if (nextClassName === null) return false;

    const newCode = updateElementClassName(
      activeFrame.code,
      activeElementId,
      activeFrame.id,
      nextClassName,
    );
    // null means the class list is an expression (`className={cn(...)}`).
    // There's nothing static to rewrite, so let the caller fall back.
    if (!newCode) return false;
    updateStateCode(activeStateId, newCode);
    return true;
  };

  // Atomic multi-key style writer. Chains sequential updateStyleObjectProperty
  // calls on the working code string, then commits a single state update at
  // the end. Needed for cases like expanding a spacing shorthand (`margin:
  // "2rem auto"`) into 4 side keys + clearing the shorthand, where a
  // sequence of individual handleCssChange calls would race on state.
  const handleCssChangeMany = (
    updates: Array<{ styleKey: string; value: string | null }>,
  ) => {
    if (!activeFrame?.code || !activeElementId) return;
    let code = activeFrame.code;
    let changed = false;
    for (const { styleKey, value } of updates) {
      const next = updateStyleObjectProperty(
        code,
        activeElementId,
        activeFrame.id,
        styleKey,
        value,
      );
      if (next) {
        code = next;
        changed = true;
      }
    }
    if (changed) updateStateCode(activeStateId, code);
  };

  // Atomic multi-prop writer. Chains updateElementProp over the working code
  // string then commits once — the prop-side analogue of handleCssChangeMany.
  // Needed when a single compact axis edit writes two side props (`pt` + `pb`)
  // in one tick; sequential handlePropChange calls would race on state. A
  // `null` value clears the prop (same as handlePropClear).
  const handlePropChangeMany = (
    updates: Array<{
      name: string;
      value: string | null;
      type: "string" | "expression" | "boolean" | "number";
    }>,
  ) => {
    if (!activeFrame?.code || !activeElementId) return;
    let code = activeFrame.code;
    let changed = false;
    for (const { name, value, type } of updates) {
      let finalValue: any = value;
      let finalType: "string" | "expression" | "boolean" | "number" = type;
      if (value === null) {
        finalValue = null;
        finalType = "string";
      } else if (type === "number") {
        finalValue = Number(value);
        if (isNaN(finalValue)) continue;
      } else if (type === "boolean") {
        finalValue = value.toLowerCase() === "true";
      }
      const next = updateElementProp(
        code,
        activeElementId,
        activeFrame.id,
        name,
        finalValue,
        finalType,
      );
      if (next) {
        code = next;
        changed = true;
      }
    }
    if (changed) updateStateCode(activeStateId, code);
  };

  // Look up prop schema from the active design system adapter.
  //
  // The AST emits the full JSX tag name as it appears in source. When a
  // design system sets `scopeNamespace` (e.g. Radix exposes `RadixUI`),
  // elements can be authored as either `<Flex>` or `<RadixUI.Flex>` and both
  // render correctly, but the YAML's `tagName` field only covers the bare form.
  // If the exact lookup misses and the name starts with a dot-qualified prefix,
  // retry with the first segment stripped. That handles `<RadixUI.Flex>` →
  // `tagName: Flex` and `<RadixUI.TextField.Root>` → `tagName: TextField.Root`
  // in one rule, without the panel needing to know the namespace string
  // explicitly.
  // Index components by tagName so prop-schema lookup on every element
  // selection is O(1) instead of a linear scan over a large catalog (issue
  // #158). Cached per adapter identity (stable per DS load) in a module-level
  // WeakMap rather than a hook, so it sits cleanly after the component's early
  // returns. Mirrors the old `.find` filter: only definitions that declare
  // props, first match wins.
  const componentsByTag = getComponentsByTagIndex(activeAdapter);
  const findDef = (tagName: string) =>
    componentsByTag.get(tagName) ?? componentsByTag.get(normalizeTagKey(tagName));
  const componentDef =
    findDef(name) ??
    (name.includes(".")
      ? findDef(name.substring(name.indexOf(".") + 1))
      : undefined);
  // Default fallback list shown when the design system doesn't declare
  // component-specific props. React: JSX-flavoured (`className`, `style`
  // object). Vue: template-flavoured (`class` string, no children — Vue
  // uses slot syntax via inner template; no JSX style object).
  const reactFallback: PropSchema[] = [
    { name: "children", type: "expression", label: "Content" },
    { name: "className", type: "string", label: "Class Name" },
    { name: "style", type: "expression", label: "Style Object" },
  ];
  const vueFallback: PropSchema[] = [
    { name: "class", type: "string", label: "Class" },
  ];
  // Vue projects always get the Vue-shaped fallback regardless of what the
  // design system YAML declares. The current YAML starter template (frontend
  // src/adapters/yamlSchema.ts and daemon design_system_templates.rs) writes
  // React-shaped fallbackProps into every newly-created DS, so trusting it
  // would surface JSX prop names (`children`, `className`, `style`) on Vue
  // states. Until those starters branch on framework, the panel forces the
  // Vue fallback for Vue projects.
  const fallback: PropSchema[] =
    framework === "vue"
      ? vueFallback
      : activeAdapter.fallbackProps?.length
        ? activeAdapter.fallbackProps
        : reactFallback;
  const baseFields = componentDef?.props.length ? componentDef.props : fallback;

  // Merge existing props from AST with the configurable list so we show values that actually exist
  // Even if they aren't in the default config list
  const allProps = [...baseFields];
  Object.keys(props).forEach((existingPropName) => {
    if (existingPropName === "data-pid") return; // internal plumbing, don't expose
    if (!allProps.find((p) => p.name === existingPropName)) {
      allProps.push({
        name: existingPropName,
        type: props[existingPropName].type,
        label: existingPropName,
      });
    }
  });

  // Spacing props absorbed into the box-model widget (p/pt/pr/pb/pl and m
  // siblings). They're edited through the Layout section's SpacingBox, so
  // hide them from the component-props list to avoid showing the same
  // value twice. `style` is also hidden — every key inside it is edited
  // through the CSS panels below (Layout / Spacing / etc.), and exposing
  // the raw Style Object input at the top makes the two fight each other.
  const absorbedSpacingSchemas = allProps.filter(isAbsorbedSpacingSchema);
  const visibleProps = allProps.filter(
    (p) => !isAbsorbedSpacingSchema(p) && p.name !== "style",
  );

  // Native HTML tags (lowercase, e.g. <h2>, <div>) don't take design-system
  // props. They'd only ever show the generic className/style fallback, which
  // is edited through the Layout/CSS panels below. Show the Props section only
  // for actual components: anything the DS declares (componentDef) or a
  // capitalised JSX tag. Same uppercase = component convention as
  // src/adapters/runtimeErrorHints.ts.
  //
  // Vue has a second convention the uppercase test can't see: a hyphenated tag
  // is always a component, since HTML has no hyphenated native element, which
  // is why custom elements are required to have one.
  const showProps =
    !!componentDef ||
    /^[A-Z]/.test(name) ||
    (framework === "vue" && name.includes("-"));
  // The Text-style switcher shows for any text element: plain-HTML text tags
  // (p, h1–h6, span, label, blockquote, small) and design-system typography
  // elements whose tag is the root of a declared `typography:` style (e.g.
  // `<Text>` / `<Heading>`). The latter only light up once a DS opts in by
  // declaring styles. Until then we can't know `<Text>` is text, so we fall
  // back to the plain-HTML tags via `isTextTag`.
  // …plus any element carrying a class one of those styles declares. That last
  // clause is what puts the switcher on a `<div>`, which is where most text in a
  // real screen sits, without offering it on every layout container.
  //
  // Note what that clause cannot do: it needs class tokens it can *read*, so an
  // element whose class list is an expression (`className={cn('text-base')}`)
  // contributes none and gets no switcher. That is deliberate. The alternative
  // is to guess at the literals inside the expression, and the cost of guessing
  // wrong is offering the switcher on every layout container in the frame.
  const showRoleSwitcher =
    isTextTag(name) ||
    textStyleTags.has(name) ||
    elementClassTokens.some((t) => textStyleGov.classTokens.has(t));
  const showTransitions =
    !!props["data-pid"]?.value && activeFrame?.kind === "state";

  return (
    <InspectorPanel>
      <InspectorHeader
        title={
          <Text as="code" size="sm" tone="secondary">
            &lt;{name}&gt;
          </Text>
        }
        onClose={() => setActiveElementId(null)}
      >
        {showRoleSwitcher && (
          <PropertyRow label="Text style" gap={1.5}>
            <TextStyleSelect
              value={currentStyleId}
              options={textStyles}
              blocked={blockedStyles}
              onChange={handleTextStyleChange}
            />
            {blockedNote && (
              <Text size="sm" tone="secondary">
                {blockedNote}
              </Text>
            )}
          </PropertyRow>
        )}
        {componentDef?.description && (
          <Text as="div" size="xs" tone="secondary">
            {componentDef.description}
          </Text>
        )}
        {(componentDef?.docsUrl || componentDef?.requires?.length) && (
          <Text as="div" size="2xs" tone="secondary">
            <Row gap={3}>
              {componentDef.docsUrl && (
                <TextLink
                  href={componentDef.docsUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  Docs ↗
                </TextLink>
              )}
              {componentDef.requires && componentDef.requires.length > 0 && (
                <span title="These components must be present in the project for this one to work.">
                  Requires: <code>{componentDef.requires.join(", ")}</code>
                </span>
              )}
            </Row>
          </Text>
        )}
        {/* Inspector "Ask for changes" — sits beneath the element name. The
            caller sizes it to its content rather than full-bleed. */}
        {headerAction}
      </InspectorHeader>

      <Stack padding={4} gap={4}>
        {showProps && (
          <SectionHeader
            title="Props"
            description="Component properties from the design system."
            first
          />
        )}
        {showProps &&
          visibleProps.map((propConfig) => {
            const propData = props[propConfig.name];
            const currentValue = propData ? String(propData.value) : "";

            // Resolve icon options from schema (iconOptions field on PropSchema)
            const resolvedIconOptions: IconToggleOption[] | null =
              propConfig.iconOptions
                ? propConfig.iconOptions.map(
                    (opt: {
                      value: string;
                      iconKey: string;
                      title: string;
                    }) => ({
                      value: opt.value,
                      icon: iconRegistry[opt.iconKey] || opt.iconKey,
                      title: opt.title,
                    }),
                  )
                : null;

            // Resolve segmented control options from schema (options field on PropSchema).
            // The schema accepts string|number|boolean for `value` so authors can write
            // bare YAML scalars; the picker is string-only, so coerce here.
            const resolvedOptions: { label: string; value: string }[] | null =
              propConfig.options
                ? propConfig.options.map((opt) => ({
                    label: opt.label,
                    value: String(opt.value),
                  }))
                : null;

            // Determine input icon prefix based on prop name
            const prefixIconKey = [
              "p",
              "px",
              "py",
              "pt",
              "pb",
              "pl",
              "pr",
            ].includes(propConfig.name)
              ? "padding"
              : ["m", "mx", "my", "mt", "mb", "ml", "mr"].includes(
                    propConfig.name,
                  )
                ? "margin"
                : propConfig.name === "gap"
                  ? "gap"
                  : propConfig.name === "width"
                    ? "width"
                    : propConfig.name === "height"
                      ? "height"
                      : propConfig.name === "radius"
                        ? "radius"
                        : ["children", "label", "placeholder", "text"].includes(
                              propConfig.name,
                            )
                          ? "text"
                          : null;
            const prefixIcon = prefixIconKey
              ? iconRegistry[prefixIconKey]
              : null;

            // Responsive wrapping targets only the string-valued pickers
            // (token / color / options / plain text). Boolean stays a
            // simple select and icon writes a JSX expression — neither
            // is semantically responsive, so they bypass the tab strip
            // even when the flag is set.
            const isResponsiveCandidate =
              propConfig.responsive === true &&
              propConfig.type !== "boolean" &&
              propConfig.type !== "icon" &&
              propConfig.type !== "expression";
            const breakpointTokens = activeAdapter.tokens?.breakpoints ?? [];

            // Renders the core picker UI for a given value + setter.
            // Used directly in the non-responsive path, and invoked
            // per-breakpoint by `ResponsivePropEditor`.
            const renderStringPicker = (
              value: string,
              onChange: (v: string) => void,
            ) => (
              <>
                {resolvedIconOptions && (
                  <IconToggleGroup
                    value={value}
                    options={resolvedIconOptions}
                    onChange={onChange}
                  />
                )}

                {!resolvedIconOptions && resolvedOptions && (
                  <OptionChips
                    value={value || resolvedOptions[0]?.value || ""}
                    options={resolvedOptions}
                    onChange={onChange}
                  />
                )}

                {propConfig.type === "color" ? (
                  <PropColorPicker
                    value={value}
                    tokens={activeAdapter.tokens?.colors ?? []}
                    onChange={onChange}
                  />
                ) : propConfig.type === "token" ? (
                  <PropTokenPicker
                    value={value}
                    tokens={lengthTokensForKind(
                      propConfig.tokenKind,
                      activeAdapter.tokens,
                    )}
                    placeholder={`Add ${propConfig.name}…`}
                    onChange={onChange}
                  />
                ) : !resolvedIconOptions && !resolvedOptions ? (
                  <InspectorInput
                    icon={prefixIcon}
                    placeholder={`Add ${propConfig.name}...`}
                    value={value}
                    onChange={(e) => onChange(e.target.value)}
                  />
                ) : null}
              </>
            );

            return (
              <PropertyRow
                key={propConfig.name}
                label={propConfig.label || propConfig.name}
              >
                {propConfig.type === "boolean" ||
                propData?.type === "boolean" ? (
                  <Select
                    value={currentValue}
                    onChange={(e) =>
                      handlePropChange(
                        propConfig.name,
                        e.target.value,
                        "boolean",
                      )
                    }
                  >
                    <option value="">Not set</option>
                    <option value="true">True</option>
                    <option value="false">False</option>
                  </Select>
                ) : isResponsiveCandidate &&
                  breakpointTokens.length > 0 &&
                  framework !== "vue" ? (
                  // ResponsivePropEditor serialises to a JS object literal
                  // `{initial: "4", md: "8"}` — fine as a JSX expression but
                  // doesn't translate cleanly into Vue's `:prop="..."`
                  // binding syntax without extra wrapping. Vue falls through.
                  <ResponsivePropEditor
                    currentValue={currentValue}
                    currentType={propData?.type ?? "string"}
                    breakpoints={breakpointTokens}
                    renderPicker={renderStringPicker}
                    onChange={(value, type) =>
                      handlePropChange(propConfig.name, value, type)
                    }
                  />
                ) : (
                  renderStringPicker(currentValue, (v) =>
                    handlePropChange(propConfig.name, v, "string"),
                  )
                )}
              </PropertyRow>
            );
          })}

        {/* Transitions section is state-frame only. Canvas-element
                    drafts are off-graph by design — the transition picker
                    filters them out too, so there's no valid from/to
                    pairing involving one. */}
        {showTransitions && (
          <>
            <SectionHeader
              title="Transitions"
              description="Triggers that move to another state when this element is interacted with."
              first={!showProps}
            />
            <ElementTransitionSection
              elementPid={props["data-pid"].value as string}
              stateId={activeStateId}
              transitions={project?.transitions ?? []}
              states={project?.states ?? []}
              onAttach={(transitionId, pid) =>
                attachTransitionToElement(transitionId, pid)
              }
              onDetach={(transitionId) =>
                attachTransitionToElement(transitionId, null)
              }
              onCreateAndAttach={(toStateId, label, pid) => {
                const id = `t-${Date.now()}`;
                addTransition({
                  id,
                  fromStateId: activeStateId,
                  toStateId,
                  label,
                  fromElementPid: pid,
                });
              }}
              onSelectTransition={(id) => setSelectedTransitionId(id)}
            />
          </>
        )}

        <SectionHeader
          title="Styles"
          description="CSS overrides applied to this element's style prop."
          first={!showProps && !showTransitions}
        />
        {declaredEntries === null ? (
          <Stack paddingY={1}>
            <Text as="div" size="xs" tone="secondary">
            {framework === "vue"
              ? "Statecraft cannot read this element's inline styles. They are set by an expression, or by a style attribute and a :style binding together. Edit them in code to use the CSS panel."
              : "Element's style prop is a computed expression — edit it in code to use the CSS panel."}
            </Text>
          </Stack>
        ) : (
          (() => {
            // Effective `display` drives conditional visibility of
            // flex-container substyles (flex-direction, justify-content,
            // align-items, etc.). Declared override wins over the
            // computed value; falls back to "block" for elements that
            // haven't laid out yet.
            const declaredDisplay = declaredEntries.display
              ? unquoteStyleValueSource(declaredEntries.display).trim()
              : "";
            const effectiveDisplay =
              declaredDisplay || (computedValues["display"] || "block").trim();
            return CSS_PROPERTY_GROUPS.map((group) => {
              // Pull spacing + sizing defs out of this group so
              // they can render through their compact widgets at
              // the top of the group. The remaining properties
              // keep their stacked-row rendering.
              const spacingDefs = group.properties.filter(isCssSpacingDef);
              const sizingDefs = group.properties.filter(isSizingDef);
              const otherDefs = group.properties.filter(
                (d) =>
                  !isCssSpacingDef(d) &&
                  !isSizingDef(d) &&
                  (d.showWhen
                    ? d.showWhen({ display: effectiveDisplay })
                    : true),
              );
              const findDef = (key: string) =>
                sizingDefs.find((d) => d.styleKey === key) ?? null;
              const widthDef = findDef("width");
              const heightDef = findDef("height");
              return (
                <PropertyGroup key={group.id} label={group.label}>
                    {widthDef && (
                      <SizeRow
                        dim="width"
                        mainDef={widthDef}
                        minDef={findDef("minWidth")}
                        maxDef={findDef("maxWidth")}
                        iconRegistry={iconRegistry}
                        styleEntries={declaredEntries || {}}
                        computedValues={computedValues}
                        onChange={handleCssChange}
                      />
                    )}
                    {heightDef && (
                      <SizeRow
                        dim="height"
                        mainDef={heightDef}
                        minDef={findDef("minHeight")}
                        maxDef={findDef("maxHeight")}
                        iconRegistry={iconRegistry}
                        styleEntries={declaredEntries || {}}
                        computedValues={computedValues}
                        onChange={handleCssChange}
                      />
                    )}
                    {spacingDefs.length > 0 && (
                      <SpacingBox
                        spacingSchemas={absorbedSpacingSchemas}
                        elementProps={props}
                        breakpoints={activeAdapter.tokens?.breakpoints ?? []}
                        onPropChange={handlePropChange}
                        onPropClear={handlePropClear}
                        onPropChangeMany={handlePropChangeMany}
                        cssDefs={spacingDefs}
                        styleEntries={declaredEntries || {}}
                        computedValues={computedValues}
                        onCssChange={handleCssChange}
                        onCssChangeMany={handleCssChangeMany}
                        lengthTokens={lengthTokensForKind(
                          "spacing",
                          activeAdapter.tokens,
                        )}
                        elementId={activeElementId}
                      />
                    )}
                    {otherDefs.map((def) => (
                      <CssPropertyRow
                        key={def.styleKey}
                        def={def}
                        declaredSrc={declaredEntries[def.styleKey]}
                        computedValue={computedValues[def.cssName] || ""}
                        aliasName={
                          def.aliasPropNames?.find(
                            (n) => props[n] !== undefined,
                          ) || null
                        }
                        // Only when the class is what's showing — an inline
                        // style on the same property wins, and labelling it
                        // with the class it beat would be misleading.
                        sourceClassName={
                          styleEntries?.[def.styleKey] === undefined
                            ? classEntries[def.styleKey]?.className
                            : null
                        }
                        iconRegistry={iconRegistry}
                        colorTokens={activeAdapter.tokens?.colors || []}
                        lengthTokens={lengthTokensForKind(
                          def.tokenKind,
                          activeAdapter.tokens,
                        )}
                        onChange={handleCssChange}
                      />
                    ))}
                </PropertyGroup>
              );
            });
          })()
        )}
        {/* Classes the panel deliberately doesn't interpret. Shown rather than
            hidden so an element styled by responsive or interaction variants
            doesn't look unstyled. The rows above describe the base state only,
            and without this the difference is invisible. */}
        {isTailwindFrame && parsedClasses.passthrough.length > 0 && (
          <Stack paddingY={3} gap={1}>
            <SectionHeader
              title="Other classes"
              description="Variants are not editable here yet. They're preserved exactly as written."
            />
            <ChipRow>
              {parsedClasses.passthrough.map((token) => (
                <InlineChip
                  key={token.index}
                  mono
                  title={`Applies when: ${token.variants.join(", ")}`}
                >
                  {token.raw}
                </InlineChip>
              ))}
            </ChipRow>
          </Stack>
        )}
      </Stack>
    </InspectorPanel>
  );
};

interface CssPropertyRowProps {
  def: CssPropertyDef;
  declaredSrc: string | undefined;
  computedValue: string;
  aliasName: string | null;
  /**
   * The utility class this row's value came from, when it wasn't declared
   * inline. Shown as a chip so the value's origin is legible. Otherwise a
   * field populated from `text-3xl` looks identical to one the user typed, and
   * editing it (which writes an inline style) would appear to come from
   * nowhere.
   */
  sourceClassName?: string | null;
  iconRegistry: Record<string, React.ReactNode>;
  colorTokens: ColorToken[];
  lengthTokens: LengthToken[];
  onChange: (styleKey: string, value: string) => void;
}

const CssPropertyRow: React.FC<CssPropertyRowProps> = ({
  def,
  declaredSrc,
  computedValue,
  aliasName,
  sourceClassName,
  iconRegistry,
  colorTokens,
  lengthTokens,
  onChange,
}) => {
  const declared =
    declaredSrc !== undefined ? unquoteStyleValueSource(declaredSrc) : "";
  const [draft, setDraft] = useState(declared);

  // Sync local draft when the declared value changes externally (e.g. code edit).
  useEffect(() => {
    setDraft(declared);
  }, [declared]);

  const commit = (value: string) => {
    setDraft(value);
    onChange(def.styleKey, value);
  };

  // Where the value came from, beside the label: the component prop this
  // style overrides, or the utility class it was read from.
  const labelAccessory =
    aliasName || sourceClassName ? (
      <>
        {aliasName && (
          <InlineChip title={`Overrides the component's \`${aliasName}\` prop`}>
            overrides {aliasName}
          </InlineChip>
        )}
        {sourceClassName && (
          <InlineChip
            mono
            title={`Set by the \`${sourceClassName}\` class. Editing this writes an inline style, which overrides it.`}
          >
            {sourceClassName}
          </InlineChip>
        )}
      </>
    ) : undefined;

  const prefixIcon = def.iconKey ? iconRegistry[def.iconKey] : null;
  const placeholder = computedValue || `Add ${def.label.toLowerCase()}...`;

  if (def.editor === "select" && def.options) {
    const selected = declared || computedValue;
    return (
      <PropertyRow label={def.label} labelAccessory={labelAccessory}>
        <OptionChips
          value={selected}
          options={def.options}
          onChange={(val) => commit(val)}
        />
      </PropertyRow>
    );
  }

  if (def.editor === "color") {
    const hexFromDeclared = cssColorToHex(declared);
    const hexFromComputed = cssColorToHex(computedValue);
    const hex = hexFromDeclared || hexFromComputed || "#000000";
    const activeHex = (hexFromDeclared || hexFromComputed || "").toLowerCase();
    return (
      <PropertyRow label={def.label} labelAccessory={labelAccessory} gap={1.5}>
        {colorTokens.length > 0 && (
          <ChipRow>
            {colorTokens.map((token) => {
              const tokenHex = (
                cssColorToHex(token.value) || token.value
              ).toLowerCase();
              const isActive = !!activeHex && tokenHex === activeHex;
              return (
                <ColorSwatch
                  key={`${token.name}-${token.value}`}
                  color={token.value}
                  active={isActive}
                  title={`${token.name} — ${token.value}`}
                  onClick={() => commit(token.value)}
                />
              );
            })}
          </ChipRow>
        )}
        <Row gap={2}>
          <ColorWell value={hex} onChange={(e) => commit(e.target.value)} />
          <InspectorInput
            grow
            muted={!declared}
            placeholder={placeholder}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={(e) => commit(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
          />
        </Row>
      </PropertyRow>
    );
  }

  const activeLengthValue = (declared || computedValue || "")
    .trim()
    .toLowerCase();

  return (
    <PropertyRow label={def.label} labelAccessory={labelAccessory} gap={1.5}>
      {lengthTokens.length > 0 && (
        <ChipRow>
          {lengthTokens.map((token) => (
            <TokenChip
              key={`${token.name}-${token.value}`}
              active={activeLengthValue === token.value.trim().toLowerCase()}
              title={`${token.name} — ${token.value}`}
              onClick={() => commit(token.value)}
            >
              {token.name}
            </TokenChip>
          ))}
        </ChipRow>
      )}
      {def.editor === "text" ? (
        // Free-form values like `flex: 1 1 auto`, `border: 1px solid #ccc`,
        // `font-family: Inter, sans-serif`, or unitless numbers (opacity,
        // z-index, font-weight). LengthInput's split-input + unit dropdown
        // would be wrong here.
        <InspectorInput
          icon={prefixIcon}
          muted={!declared}
          placeholder={placeholder}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={(e) => commit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
        />
      ) : (
        <LengthInput
          value={declared}
          placeholder={placeholder}
          prefixIcon={prefixIcon}
          onCommit={(v) => commit(v)}
        />
      )}
    </PropertyRow>
  );
};

// ---------------------------------------------------------------------------
// Transition-related subcomponents
// ---------------------------------------------------------------------------

interface ElementTransitionSectionProps {
  elementPid: string | undefined;
  stateId: string;
  transitions: import("../types").Transition[];
  states: import("../types").State[];
  onAttach: (transitionId: string, pid: string) => void;
  onDetach: (transitionId: string) => void;
  onCreateAndAttach: (toStateId: string, label: string, pid: string) => void;
  onSelectTransition: (id: string) => void;
}

const ElementTransitionSection: React.FC<ElementTransitionSectionProps> = ({
  elementPid,
  stateId,
  transitions,
  states,
  onAttach,
  onDetach,
  onCreateAndAttach,
  onSelectTransition,
}) => {
  const [adding, setAdding] = useState(false);
  const [newLabel, setNewLabel] = useState("on click");
  const [newToStateId, setNewToStateId] = useState(states[0]?.id ?? "");
  const [pickExistingId, setPickExistingId] = useState("");

  if (!elementPid) return null;

  const attached = transitions.find(
    (t) => t.fromElementPid === elementPid && t.fromStateId === stateId,
  );
  const availableExisting = transitions.filter(
    (t) => t.fromStateId === stateId && t.fromElementPid !== elementPid,
  );
  const stateName = (id: string) => states.find((s) => s.id === id)?.name ?? id;

  return (
    <PropertyRow label="On click" caps gap={2}>
      {attached ? (
        <LinkedItem
          title={attached.label || "(untitled)"}
          meta={<>→ {stateName(attached.toStateId)}</>}
          onOpen={() => onSelectTransition(attached.id)}
          onRemove={() => onDetach(attached.id)}
          removeLabel="Detach transition"
        />
      ) : adding ? (
        <Stack gap={1.5}>
          {availableExisting.length > 0 && (
            <>
              <Select
                value={pickExistingId}
                onChange={(e) => setPickExistingId(e.target.value)}
              >
                <option value="">Attach existing transition…</option>
                {availableExisting.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label || "(untitled)"} → {stateName(t.toStateId)}
                  </option>
                ))}
              </Select>
              {pickExistingId && (
                <Button
                  variant="primary"
                  onClick={() => {
                    onAttach(pickExistingId, elementPid);
                    setAdding(false);
                    setPickExistingId("");
                  }}
                >
                  Attach
                </Button>
              )}
              <Text as="div" size="2xs" tone="secondary" align="center">
                or create new
              </Text>
            </>
          )}
          <Input
            type="text"
            placeholder="Label (e.g. 'on submit')"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
          />
          <Select
            value={newToStateId}
            onChange={(e) => setNewToStateId(e.target.value)}
          >
            {states.map((s) => (
              <option key={s.id} value={s.id}>
                → {s.name}
              </option>
            ))}
          </Select>
          <Row gap={1.5}>
            <Button
              variant="primary"
              onClick={() => {
                onCreateAndAttach(newToStateId, newLabel, elementPid);
                setAdding(false);
              }}
              disabled={!newToStateId || !newLabel}
            >
              Create
            </Button>
            <Button variant="secondary" onClick={() => setAdding(false)}>
              Cancel
            </Button>
          </Row>
        </Stack>
      ) : (
        <Button variant="secondary" onClick={() => setAdding(true)}>
          + Add transition
        </Button>
      )}
    </PropertyRow>
  );
};

interface TransitionEditorPanelProps {
  label: string;
  fromStateId: string;
  toStateId: string;
  sourceElementName: string | null;
  states: import("../types").State[];
  pickingSource: boolean;
  pickingTarget: boolean;
  onClose: () => void;
  onUpdateLabel: (v: string) => void;
  onUpdateToStateId: (v: string) => void;
  onJumpToSource: () => void;
  onStartPickSource: () => void;
  onCancelPickSource: () => void;
  onStartPickTarget: () => void;
  onCancelPickTarget: () => void;
  onDelete: () => void;
}

const TransitionEditorPanel: React.FC<TransitionEditorPanelProps> = ({
  label,
  fromStateId,
  toStateId,
  sourceElementName,
  states,
  pickingSource,
  pickingTarget,
  onClose,
  onUpdateLabel,
  onUpdateToStateId,
  onJumpToSource,
  onStartPickSource,
  onCancelPickSource,
  onStartPickTarget,
  onCancelPickTarget,
  onDelete,
}) => {
  const [draftLabel, setDraftLabel] = useState(label);
  useEffect(() => {
    setDraftLabel(label);
  }, [label]);
  const stateName = (id: string) => states.find((s) => s.id === id)?.name ?? id;

  return (
    <InspectorPanel>
      <InspectorHeader
        eyebrow="Transition"
        title={
          <Text as="div" size="base" weight="semibold">
            {stateName(fromStateId)} → {stateName(toStateId)}
          </Text>
        }
        onClose={onClose}
      />
      <Stack padding={4} gap={4}>
        <PropertyRow label="Name">
          <Input
            type="text"
            value={draftLabel}
            onChange={(e) => setDraftLabel(e.target.value)}
            onBlur={() => {
              if (draftLabel !== label) onUpdateLabel(draftLabel);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
          />
        </PropertyRow>
        <PropertyRow label="From" gap={1.5}>
          <Row wrap gap={1.5} justify={sourceElementName ? "between" : "end"}>
            {sourceElementName && (
              <ElementChip
                element={sourceElementName}
                context={stateName(fromStateId)}
                title="Jump to element"
                onClick={onJumpToSource}
              />
            )}
            <ToggleIconButton
              pressed={pickingSource}
              onClick={pickingSource ? onCancelPickSource : onStartPickSource}
              label={
                pickingSource ? "Cancel retarget" : "Retarget source element"
              }
            >
              <Crosshair2Icon />
            </ToggleIconButton>
          </Row>
          {pickingSource && (
            <Text as="div" size="xs" tone="accent">
              Click an element on the canvas to set as source.
            </Text>
          )}
        </PropertyRow>
        <PropertyRow label="To state">
          <Row gap={1.5}>
            <Select
              value={toStateId}
              onChange={(e) => onUpdateToStateId(e.target.value)}
            >
              {states.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
            <ToggleIconButton
              pressed={pickingTarget}
              onClick={pickingTarget ? onCancelPickTarget : onStartPickTarget}
              label={
                pickingTarget
                  ? "Cancel target pick"
                  : "Pick target state on canvas"
              }
            >
              <Crosshair2Icon />
            </ToggleIconButton>
          </Row>
          {pickingTarget && (
            <Text as="div" size="xs" tone="accent">
              Click a state frame on the canvas to set as target.
            </Text>
          )}
        </PropertyRow>
        <Button variant="ghost" tone="danger" onClick={onDelete}>
          Delete transition
        </Button>
      </Stack>
    </InspectorPanel>
  );
};

// No-selection panel: project-wide frame appearance settings. It lives here
// rather than in Sidebar because the panel's "no element selected" slot was
// otherwise just a hint message. Reusing it gives users a place to tint every
// frame at once when they want them to read distinctly from the canvas
// backdrop. Empty value = no override (transparent / no border), which is
// distinct from a deliberate white pick.
interface FrameAppearancePanelProps {
  frameBorderColor: string;
  onChangeBorderColor: (value: string) => void;
  frameBackground: string;
  onChangeBackground: (value: string) => void;
  colorTokens: ColorToken[];
  disabled: boolean;
  componentOptions: { label: string; tagName: string }[];
  /** Catalog for the Text-component picker: text/typography components rather
   *  than containers, so it's a separate list from `componentOptions`. */
  textComponentOptions: { label: string; tagName: string }[];
  groupComponent: string;
  flexGroupComponent: string;
  textComponent: string;
  onChangeGroupComponent: (value: string) => void;
  onChangeFlexGroupComponent: (value: string) => void;
  onChangeTextComponent: (value: string) => void;
  workspaceGroupDefault: string | null;
  workspaceFlexGroupDefault: string | null;
  workspaceTextDefault: string | null;
  onSetWorkspaceGroupDefault?: (value: string) => void;
  onSetWorkspaceFlexGroupDefault?: (value: string) => void;
  onSetWorkspaceTextDefault?: (value: string) => void;
  /** Sidebar (Details card) presentation: lightweight `.label` headers and no
   *  outer panel chrome, so it matches the Goal/Description/Dimensions sections
   *  instead of the heavier right-panel SectionHeader styling. */
  compact?: boolean;
}

export const FrameAppearancePanel: React.FC<FrameAppearancePanelProps> = ({
  frameBorderColor,
  onChangeBorderColor,
  frameBackground,
  onChangeBackground,
  colorTokens,
  disabled,
  componentOptions,
  textComponentOptions,
  groupComponent,
  flexGroupComponent,
  textComponent,
  onChangeGroupComponent,
  onChangeFlexGroupComponent,
  onChangeTextComponent,
  workspaceGroupDefault,
  workspaceFlexGroupDefault,
  workspaceTextDefault,
  onSetWorkspaceGroupDefault,
  onSetWorkspaceFlexGroupDefault,
  onSetWorkspaceTextDefault,
  compact,
}) => {
  const colorRows = (
    <>
      <FrameColorRow
        label="Background"
        value={frameBackground}
        onChange={onChangeBackground}
        colorTokens={colorTokens}
      />
      <FrameColorRow
        label="Border"
        value={frameBorderColor}
        onChange={onChangeBorderColor}
        colorTokens={colorTokens}
      />
    </>
  );
  const componentRows = (
    <>
      <GroupComponentRow
        label="Group component"
        defaultLabel="<div>"
        value={groupComponent}
        onChange={onChangeGroupComponent}
        componentOptions={componentOptions}
        workspaceDefault={workspaceGroupDefault}
        onSetWorkspaceDefault={onSetWorkspaceGroupDefault}
      />
      <GroupComponentRow
        label="Flex Group component"
        defaultLabel="inline-flex <div>"
        value={flexGroupComponent}
        onChange={onChangeFlexGroupComponent}
        componentOptions={componentOptions}
        workspaceDefault={workspaceFlexGroupDefault}
        onSetWorkspaceDefault={onSetWorkspaceFlexGroupDefault}
      />
      <GroupComponentRow
        label="Text component"
        defaultLabel="<p>"
        value={textComponent}
        onChange={onChangeTextComponent}
        componentOptions={textComponentOptions}
        workspaceDefault={workspaceTextDefault}
        onSetWorkspaceDefault={onSetWorkspaceTextDefault}
      />
    </>
  );

  // Sidebar (Details card) variant, matching the Goal/Description/Dimensions
  // sections: a `.label` sub-header for Grouping, no big title, SectionHeader
  // chrome or outer scroll wrapper (the surrounding sidebar-section owns
  // those).
  if (compact) {
    return (
      <InspectorPanel inline disabled={disabled}>
        <Stack gap={4}>
          <Stack gap={3}>{colorRows}</Stack>
          <Stack gap={3}>{componentRows}</Stack>
        </Stack>
      </InspectorPanel>
    );
  }

  return (
    <InspectorPanel disabled={disabled}>
      <Stack padding={4} gap={4}>
        <Text as="div" size="base" weight="bold" tone="primary">
          Frame defaults
        </Text>
        <Stack>
          <Stack gap={2}>
            <SectionHeader
              title="Appearance"
              description="Applies to every state frame. Helpful when frames have empty space and need to read distinctly from the canvas."
              first
            />
            <Stack gap={4}>{colorRows}</Stack>
          </Stack>
          <Stack gap={2}>
            <SectionHeader
              title="Grouping & text"
              description={`Which components Group (${modKey()}G), Flex Group (${isMacPlatform() ? "⌘⇧G" : "Ctrl+Shift+G"}), and the Text tool (T) insert.`}
            />
            <Stack gap={4}>{componentRows}</Stack>
          </Stack>
        </Stack>
        <Text as="div" size="xs" tone="secondary">
          Select an element on the canvas to edit its properties instead.
        </Text>
      </Stack>
    </InspectorPanel>
  );
};

// Picker for the component that backs Group / Flex Group. A native <select>
// (the catalog can be long) whose first option stores ''. Empty means "no
// project override", so grouping falls back to the workspace default and then
// the built-in container. A "Default" tag flags when the row is on its built-in
// default; the button lifts the current pick to every project in the workspace.
// The "Default" badge reused in the dropdown trigger + the default option row.
const DefaultChip: React.FC = () => <Badge>Default</Badge>;

// Custom dropdown for the Group / Flex Group component picker. A native <select>
// can't render the "Default" chip inside its options, so this is a styled
// trigger + popover with the click-outside pattern used elsewhere (AppShell).
const StyledComponentSelect: React.FC<{
  value: string;
  builtinLabel: string;
  workspaceDefault: string | null;
  componentOptions: { label: string; tagName: string }[];
  onChange: (value: string) => void;
}> = ({
  value,
  builtinLabel,
  workspaceDefault,
  componentOptions,
  onChange,
}) => {
  const [open, setOpen] = useState(false);
  const ref = React.useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, [open]);

  const resolvedDefault = workspaceDefault || builtinLabel;
  const selected = componentOptions.find((c) => c.tagName === value);

  return (
    <Anchor ref={ref}>
      <PickerTrigger
        open={open}
        onClick={() => setOpen((o) => !o)}
        trailing={value === "" ? <DefaultChip /> : undefined}
      >
        {value === "" ? (
          <Text truncate tone="secondary">
            {resolvedDefault}
          </Text>
        ) : (
          <>
            <Text truncate>{selected?.label ?? value}</Text>
            {selected && selected.label !== selected.tagName && (
              <Text truncate size="2xs" tone="secondary">
                {selected.tagName}
              </Text>
            )}
          </>
        )}
      </PickerTrigger>
      {open && (
        <AnchoredPanel stretch maxHeight={240}>
          <MenuItem
            data-highlighted={value === "" ? "" : undefined}
            onClick={() => {
              onChange("");
              setOpen(false);
            }}
            trailing={<DefaultChip />}
          >
            <Text truncate tone="secondary">
              {resolvedDefault}
            </Text>
          </MenuItem>
          {componentOptions.map((c) => (
            <MenuItem
              key={c.tagName}
              data-highlighted={value === c.tagName ? "" : undefined}
              onClick={() => {
                onChange(c.tagName);
                setOpen(false);
              }}
            >
              <Row gap={1.5}>
                <Text truncate>{c.label}</Text>
                {c.label !== c.tagName && (
                  <Text truncate size="2xs" tone="secondary">
                    {c.tagName}
                  </Text>
                )}
              </Row>
            </MenuItem>
          ))}
        </AnchoredPanel>
      )}
    </Anchor>
  );
};

// Custom dropdown for the inspector's Text-style switcher. Mirrors
// StyledComponentSelect's trigger + popover rather than a native <select>, so
// it reads as part of the inspector instead of an OS control.
// `value` is the current style id; '' means no declared style matched the
// element (hand-edited props), and the trigger then shows a muted "Custom…".
const TextStyleSelect: React.FC<{
  value: string;
  options: { id: string; label: string }[];
  /** Styles that cannot be applied to the current element, and why. Shown
   *  dimmed with the reason as a tooltip rather than hidden: which styles the
   *  design system declares does not change with the selection, and a row that
   *  disappears reads as a missing style rather than an unavailable one. */
  blocked: ReadonlyMap<string, TextStyleProblem>;
  onChange: (id: string) => void;
}> = ({ value, options, blocked, onChange }) => {
  const [open, setOpen] = useState(false);
  const ref = React.useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, [open]);

  const selected = options.find((o) => o.id === value);

  return (
    <Anchor ref={ref} fullWidth>
      <PickerTrigger
        open={open}
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
      >
        <Text truncate tone={selected ? "primary" : "secondary"}>
          {selected ? selected.label : "Custom…"}
        </Text>
      </PickerTrigger>
      {open && (
        <AnchoredPanel stretch maxHeight={240}>
          <div role="listbox">
            {options.map((o) => {
              const problem = blocked.get(o.id);
              return (
                <MenuItem
                  key={o.id}
                  role="option"
                  aria-selected={o.id === value}
                  aria-disabled={problem ? true : undefined}
                  data-highlighted={o.id === value ? "" : undefined}
                  title={problem ? textStyleProblemMessage(problem) : undefined}
                  onClick={() => {
                    if (problem) return;
                    onChange(o.id);
                    setOpen(false);
                  }}
                >
                  <Text truncate tone={problem ? "tertiary" : undefined}>
                    {o.label}
                  </Text>
                </MenuItem>
              );
            })}
          </div>
        </AnchoredPanel>
      )}
    </Anchor>
  );
};

const GroupComponentRow: React.FC<{
  label: string;
  defaultLabel: string;
  value: string;
  onChange: (value: string) => void;
  componentOptions: { label: string; tagName: string }[];
  workspaceDefault: string | null;
  onSetWorkspaceDefault?: (value: string) => void;
}> = ({
  label,
  defaultLabel,
  value,
  onChange,
  componentOptions,
  workspaceDefault,
  onSetWorkspaceDefault,
}) => {
  // Setting the workspace default is a no-op when the current pick already
  // matches it (treating '' and "unset" as equal).
  const matchesWorkspaceDefault = (workspaceDefault ?? "") === value;
  const isSavedWorkspaceDefault = !!value && matchesWorkspaceDefault;
  // Disable when there's nothing to set: the Default option is selected (you
  // can't make "use default" the default), or the pick already is the default.
  const disableSet = value === "" || matchesWorkspaceDefault;
  return (
    <PropertyRow label={label} gap={1.5}>
      <StyledComponentSelect
        value={value}
        builtinLabel={defaultLabel}
        workspaceDefault={workspaceDefault}
        componentOptions={componentOptions}
        onChange={onChange}
      />
      {onSetWorkspaceDefault && (
        <Row>
          <Button
            size="sm"
            disabled={disableSet}
            onClick={() => onSetWorkspaceDefault(value)}
          >
            {isSavedWorkspaceDefault
              ? "✓ Workspace default"
              : "Set as workspace default"}
          </Button>
        </Row>
      )}
    </PropertyRow>
  );
};

// Native <input type="color"> can't render an empty state, so the visible
// swatch is a button (a checkerboard when there is no value, distinct from a
// deliberate white) that proxies clicks to a hidden native input.
const FrameColorRow: React.FC<{
  label: string;
  value: string;
  onChange: (value: string) => void;
  colorTokens?: ColorToken[];
}> = ({ label, value, onChange, colorTokens = [] }) => {
  const colorInputRef = React.useRef<HTMLInputElement>(null);
  const hasValue = value.trim().length > 0;
  const hex = cssColorToHex(value) || "#ffffff";
  // Highlight whichever token swatch matches the current value so the user
  // can see "yes, this frame is on Brand/primary". Match on hex form so
  // `#fff` vs `#FFFFFF` vs `rgb(255,255,255)` all resolve to the same key.
  const activeHex = (cssColorToHex(value) || "").toLowerCase();
  return (
    <PropertyRow
      label={label}
      gap={1.5}
      action={
        hasValue ? (
          <Button variant="link" size="sm" onClick={() => onChange("")}>
            Clear
          </Button>
        ) : null
      }
    >
      {colorTokens.length > 0 && (
        <ChipRow>
          {colorTokens.map((token) => {
            const tokenHex = (
              cssColorToHex(token.value) || token.value
            ).toLowerCase();
            const isActive = activeHex !== "" && tokenHex === activeHex;
            return (
              <ColorSwatch
                key={`${token.name}-${token.value}`}
                color={token.value}
                active={isActive}
                title={`${token.name} — ${token.value}`}
                onClick={() => onChange(token.value)}
              />
            );
          })}
        </ChipRow>
      )}
      <Row gap={2}>
        <ColorSwatch
          size="md"
          color={hasValue ? value : ""}
          title={hasValue ? "Pick color" : "No color — click to pick"}
          onClick={() => colorInputRef.current?.click()}
        />
        <ColorWell
          ref={colorInputRef}
          hidden
          value={hex}
          onChange={(e) => onChange(e.target.value)}
          tabIndex={-1}
          aria-hidden="true"
        />
        <InspectorInput
          grow
          placeholder="None"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      </Row>
    </PropertyRow>
  );
};

interface StickyNoteEditorPanelProps {
  note: StickyNote;
  onSetColor: (color: string) => void;
  onToggleSignature: (on: boolean) => void;
  onDelete: () => void;
  onClose: () => void;
}

const StickyNoteEditorPanel: React.FC<StickyNoteEditorPanelProps> = ({
  note,
  onSetColor,
  onToggleSignature,
  onDelete,
  onClose,
}) => {
  const hasAuthor = !!note.author;
  const signatureChecked = hasAuthor && !!note.showSignature;
  return (
    <InspectorPanel data-sticky-note-editor>
      <InspectorHeader
        eyebrow="Sticky note"
        title={
          <Text as="div" size="base" weight="semibold">
            {note.text.trim().split("\n")[0].slice(0, 40) || "Untitled"}
          </Text>
        }
        onClose={onClose}
      />
      <Stack padding={4} gap={4}>
        <PropertyRow label="Color" gap={1.5}>
          <Row gap={2}>
            {Object.entries(STICKY_COLORS).map(([key, { bg, border }]) => (
              <ColorSwatch
                key={key}
                size="md"
                round
                color={bg}
                borderColor={border}
                active={note.color === key}
                onClick={() => onSetColor(key)}
                title={key.charAt(0).toUpperCase() + key.slice(1)}
              />
            ))}
          </Row>
        </PropertyRow>
        {/* Local mode has one user, so a signature would always name them. */}
        {!runtimeConfig().localMode && (
        <Stack gap={2}>
          <Checkbox
            label="Show signature"
            checked={signatureChecked}
            disabled={!hasAuthor}
            onChange={(e) => onToggleSignature(e.target.checked)}
          />
          {!hasAuthor && (
            <Text as="div" size="xs" tone="secondary">
              No author was recorded for this note.
            </Text>
          )}
        </Stack>
        )}
        <Button variant="ghost" tone="danger" onClick={onDelete}>
          Delete sticky note
        </Button>
      </Stack>
    </InspectorPanel>
  );
};

// Compact colour picker for component props of `type: 'color'`. Clicking a chip
// writes the token's name (for example "blue"), which is what most component
// libraries accept as a colour prop: Radix accent colours, MUI theme colours,
// Chakra colorSchemes. The chip's fill comes from the token's value. For raw hex,
// users fall through to the native colour picker or text input.
const PropColorPicker: React.FC<{
  value: string;
  tokens: ColorToken[];
  onChange: (value: string) => void;
}> = ({ value, tokens, onChange }) => {
  const activeLower = (value || "").trim().toLowerCase();
  const activeHex = (cssColorToHex(value) || value || "").toLowerCase();
  const hex = cssColorToHex(value) || "#000000";
  return (
    <Stack gap={1.5}>
      {tokens.length > 0 && (
        <ChipRow>
          {tokens.map((token) => {
            const tokenHex = (
              cssColorToHex(token.value) || token.value
            ).toLowerCase();
            const isActive =
              activeLower === token.name.toLowerCase() ||
              (Boolean(activeHex) && tokenHex === activeHex);
            return (
              <ColorSwatch
                key={`${token.name}-${token.value}`}
                color={token.value}
                active={isActive}
                title={`${token.name} — ${token.value}`}
                onClick={() => onChange(token.name)}
              />
            );
          })}
        </ChipRow>
      )}
      <Row gap={2}>
        <ColorWell value={hex} onChange={(e) => onChange(e.target.value)} />
        <InspectorInput
          grow
          placeholder="Add color…"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      </Row>
    </Stack>
  );
};

/**
 * Wraps a string-valued prop editor in a breakpoint tab strip.
 *
 * The outer prop's current value is interpreted as either a scalar (display
 * in the base tab) or an object literal like `{ initial: "4", md: "8" }`
 * (one value per tab). Every edit recomputes the full per-breakpoint map and
 * either writes a scalar (when only the base is set) or serialises an object
 * literal back to the JSX — the caller's `onChange` receives the final
 * source along with the right JSX value type so the AST write knows whether
 * to emit `attr="x"` or `attr={expr}`.
 */
const ResponsivePropEditor: React.FC<{
  currentValue: string;
  currentType: "string" | "number" | "boolean" | "expression";
  breakpoints: LengthToken[];
  renderPicker: (
    value: string,
    onChange: (v: string) => void,
  ) => React.ReactNode;
  onChange: (value: string, type: "string" | "expression") => void;
}> = ({ currentValue, currentType, breakpoints, renderPicker, onChange }) => {
  const baseName = breakpoints[0]?.name;
  const [activeBreakpoint, setActiveBreakpoint] = useState<string>(
    baseName ?? "",
  );

  // Seed the per-breakpoint map from whatever's currently in the JSX: an
  // object literal gets spread across tabs; a scalar slots into the base
  // tab. Picked deterministically from props so the editor reflects any
  // external code edits.
  const breakpointValues = useMemo<Record<string, BreakpointEntry>>(() => {
    if (currentType === "expression") {
      const parsed = parseBreakpointObject(currentValue);
      if (parsed) return parsed;
      // An expression that isn't a breakpoint object literal — treat as
      // base-breakpoint expression (the editor will still show/edit it
      // but any chip-click serialises as scalar string).
      return baseName
        ? { [baseName]: { raw: currentValue, type: "expression" } }
        : {};
    }
    if (currentValue === "" || !baseName) return {};
    return { [baseName]: { raw: currentValue, type: currentType } };
  }, [currentValue, currentType, baseName]);

  const commit = (next: Record<string, BreakpointEntry>) => {
    // Strip empty slots so they don't serialise into the object literal.
    const cleaned: Record<string, BreakpointEntry> = {};
    for (const [k, v] of Object.entries(next)) {
      if (v.raw !== "") cleaned[k] = v;
    }
    const setKeys = Object.keys(cleaned);
    if (setKeys.length === 0) {
      onChange("", "string");
      return;
    }
    if (setKeys.length === 1 && baseName && setKeys[0] === baseName) {
      // Collapse to scalar when only the base breakpoint has a value.
      const only = cleaned[baseName];
      if (only.type === "string") onChange(only.raw, "string");
      else onChange(only.raw, "expression");
      return;
    }
    onChange(serializeBreakpointObject(cleaned), "expression");
  };

  if (!baseName) {
    // Design system didn't declare any breakpoints — fall back to the
    // plain picker rather than rendering a useless empty tab strip.
    return <>{renderPicker(currentValue, (v) => onChange(v, "string"))}</>;
  }

  const activeEntry = breakpointValues[activeBreakpoint];

  return (
    <Stack gap={1.5}>
      <BreakpointTabs
        value={activeBreakpoint}
        onChange={setActiveBreakpoint}
        breakpoints={breakpoints.map((bp) => ({
          name: bp.name,
          title: `${bp.name}${bp.value ? ` (${bp.value})` : ""}`,
          marked:
            bp.name !== activeBreakpoint &&
            breakpointValues[bp.name]?.raw !== undefined &&
            breakpointValues[bp.name]?.raw !== "",
        }))}
      />

      {renderPicker(activeEntry?.raw ?? "", (v) => {
        // String-only write path — the picker's onChange always
        // produces a new scalar value for the currently active
        // breakpoint. Preserve the existing type (expression stays
        // expression; everything else becomes string on write).
        const nextType: BreakpointValueType =
          activeEntry?.type === "expression" ? "expression" : "string";
        commit({
          ...breakpointValues,
          [activeBreakpoint]: { raw: v, type: nextType },
        });
      })}

      {Object.keys(breakpointValues).filter(
        (k) => k !== baseName && breakpointValues[k].raw !== "",
      ).length > 0 && (
        <Row>
          <Button
            size="sm"
            onClick={() => {
              const next = { ...breakpointValues };
              delete next[activeBreakpoint];
              commit(next);
            }}
            disabled={!activeEntry || activeEntry.raw === ""}
          >
            Clear {activeBreakpoint}
          </Button>
        </Row>
      )}
    </Stack>
  );
};

// Token chip row + free-text input for component props of `type: 'token'`.
// `tokenKind` in the YAML picks which token list feeds the chips; resolution
// to a LengthToken[] happens at the call site via `lengthTokensForKind`.
const PropTokenPicker: React.FC<{
  value: string;
  tokens: LengthToken[];
  placeholder?: string;
  onChange: (value: string) => void;
}> = ({ value, tokens, placeholder, onChange }) => {
  const active = (value || "").trim().toLowerCase();
  return (
    <Stack gap={1.5}>
      {tokens.length > 0 && (
        <ChipRow>
          {tokens.map((token) => (
            <TokenChip
              key={`${token.name}-${token.value}`}
              active={
                active === token.name.trim().toLowerCase() ||
                active === token.value.trim().toLowerCase()
              }
              title={`${token.name} — ${token.value}`}
              onClick={() => onChange(token.name)}
            >
              {token.name}
            </TokenChip>
          ))}
        </ChipRow>
      )}
      <InspectorInput
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </Stack>
  );
};
