import React, { useMemo, useEffect, useRef, useState } from "react";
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
  type ClassToken,
} from "../utils/tailwind/classStyles";
import {
  ALL_CLASSES,
  candidatesForStyleKeys,
  isWritableAsClass,
} from "../utils/tailwind/utilitySlots";
import { applyUtilityEdits } from "../utils/tailwind/applyUtility";
import {
  getNativeHtmlProps,
  getPropNameSuggestions,
  isNativeHtmlTag,
} from "../utils/nativeHtmlProps";
import { validateJsxExpression } from "../utils/externalPaste";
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
  IconButton,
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

// Per-adapter tagName -> component index (only components with props; first match wins).
const componentTagIndexCache = new WeakMap<
  DesignSystemAdapter,
  Map<string, ComponentDefinition>
>();
// Normalize to lowercase without hyphens so `<VBtn>` and `<v-btn>` resolve to the same entry.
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
      // Index exact spelling first so distinct `VBtn` and `v-btn` entries don't collide.
      if (!index.has(c.tagName)) index.set(c.tagName, c);
      const key = normalizeTagKey(c.tagName);
      if (!index.has(key)) index.set(key, c);
    }
    componentTagIndexCache.set(adapter, index);
  }
  return index;
}

// Maps each non-color CssTokenKind to its LengthToken[] field on DesignSystemTokens.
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
  /** Optional action rendered beneath the element name (e.g. "Ask for changes"). */
  headerAction?: React.ReactNode;
  /** Pan and zoom the canvas onto an element inside a frame over the command port. */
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
  const { activeAdapter, themeMode } = useDesignSystem();
  const parseError = useParseError(activeStateId);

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
  const activeFrame = findFrameSource(project, activeStateId);

  // Framework-dispatched AST utilities. Vue style helpers target `:style="{ ... }"`,
  // which has the same object-literal shape as React's `style={{ ... }}`.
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

  // Kept above early returns for stable hook order; memoized because snippet parsing runs Babel / @vue/compiler-dom.
  const textStyles = useMemo(
    () => parseTextStyles(resolveTextStyles(activeAdapter), parseSnippetOpening),
    [activeAdapter, parseSnippetOpening],
  );
  const textStyleGov = useMemo(
    () => textStyleGovernance(textStyles),
    [textStyles],
  );
  const textStyleTags = useMemo(() => textStyleRootTags(textStyles), [textStyles]);

  // Holds runtime refusals from `applyTextStyle` (e.g. element vanished or parse failure).
  const [textStyleError, setTextStyleError] = useState<string | null>(null);
  useEffect(() => {
    setTextStyleError(null);
  }, [activeElementId, activeStateId]);

  const elementInfo = useMemo(() => {
    if (!activeFrame || !activeFrame.code || !activeElementId) return null;
    return getElementInfo(activeFrame.code, activeElementId, activeFrame.id);
  }, [activeFrame, activeElementId, getElementInfo]);

  const canvasPorts = useCanvasPorts();

  // Static class list only; dynamic expressions (`className={cn(...)}`, `:class`) have no static tokens.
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
    // Canvas registers frames under `activeStateId`.
    stateId: activeStateId,
    elementId: activeElementId,
    properties: PANEL_CSS_NAMES,
    probeClasses,
    revision: activeFrame?.code,
  });
  const computedValues = frameStyle.computed;

  // Gate Tailwind utility handling on the frame's stylesheet so hand-written CSS classes are left untouched.
  const isTailwindFrame = useMemo(
    () => looksLikeTailwind(frameStyle.probed),
    [frameStyle.probed],
  );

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

  const probeFrame = useFrameStyleProbe(canvasPorts);
  // Cache probed utility class measurements per (stateId, adapterId, themeMode)
  // so repeated SpacingBox / inspector edits resolve without redundant IPC.
  const probeCacheRef = useRef<
    Map<string, Record<string, Record<string, string>>>
  >(new Map());
  const cssEditSeqRef = useRef(0);
  const latestFrameRef = useRef<{
    stateId: string | null;
    frameId: string | null;
    code: string | null;
    elementId: string | null;
    className: string;
    currentClassSets: Record<string, Record<string, string>>;
  }>({
    stateId: null,
    frameId: null,
    code: null,
    elementId: null,
    className: "",
    currentClassSets: {},
  });
  latestFrameRef.current = {
    stateId: activeStateId,
    frameId: activeFrame?.id ?? null,
    code: activeFrame?.code ?? null,
    elementId: activeElementId,
    className: elementClassName,
    currentClassSets,
  };

  // `null` means `style` is a non-literal expression (`:style="myRef"`, `style={expr}`).
  const styleEntries = useMemo(() => {
    if (!activeFrame?.code || !activeElementId)
      return {} as Record<string, string>;
    return getStyleObjectEntries(
      activeFrame.code,
      activeElementId,
      activeFrame.id,
    );
  }, [activeFrame, activeElementId, getStyleObjectEntries]);

  // Merge class-declared values underneath inline styles (matching CSS precedence).
  // Both raw computed class strings and quoted JS inline values flow through `unquoteStyleValueSource`.
  const declaredEntries = useMemo(() => {
    if (styleEntries === null) return null;
    const merged: Record<string, string> = {};
    for (const [styleKey, entry] of Object.entries(classEntries)) {
      merged[styleKey] = entry.value;
    }
    return { ...merged, ...styleEntries };
  }, [classEntries, styleEntries]);

  // Transition-mode takes precedence over element-mode (kept below hooks for stable hook order).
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
    // Prefer layout/container categories; fall back to full catalog if none match.
    const containerRe =
      /container|layout|stack|flex|grid|box|row|column|group|wrapper/i;
    const layoutComponents = activeAdapter.components.filter((c) =>
      containerRe.test(c.category),
    );
    const componentOptions = (
      layoutComponents.length > 0 ? layoutComponents : activeAdapter.components
    ).map((c) => ({ label: c.label, tagName: c.tagName }));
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
    setTimeout(() => setActiveElementId(null), 0);
    return <InspectorPanel />;
  }

  if (!elementInfo) {
    // Parse failures also make `getElementInfo` return null; surface the syntax error first.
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
  const currentStyleId = matchTextStyle(textStyles, {
    tagName: name,
    classTokens: elementClassTokens,
    styleProps: styleEntries,
    props,
  });
  // Per-element expression flags; `textStyleProblem` checks per style whether they block it.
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
  // Only show a note under the switcher when every style is blocked; otherwise row tooltips explain it.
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
    let finalValue: any = value;
    const finalType = type;

    if (type === "boolean") {
      finalValue = value.toLowerCase() === "true";
    } else if (type === "number") {
      finalValue = Number(value);
      if (isNaN(finalValue)) return;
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
    // `null` is a refusal; an unchanged string is a no-op.
    if (newCode === null) {
      setTextStyleError(
        "This text style could not be applied to this element.",
      );
      return;
    }
    if (newCode !== activeFrame.code) updateStateCode(activeStateId, newCode);
  };

  const writeInlineStylesMany = (
    updates: Array<{ styleKey: string; value: string | null }>,
  ) => {
    const latest = latestFrameRef.current;
    if (!latest.code || !latest.elementId || !latest.frameId || !latest.stateId) return;
    let code = latest.code;
    let changed = false;
    for (const { styleKey, value } of updates) {
      const normalized = value === "" ? null : value;
      const next = updateStyleObjectProperty(
        code,
        latest.elementId,
        latest.frameId,
        styleKey,
        normalized,
      );
      if (next) {
        code = next;
        changed = true;
      }
    }
    if (changed) updateStateCode(latest.stateId, code);
  };

  /**
   * Unified CSS edit commit path for both single-property (`handleCssChange`)
   * and multi-property (`handleCssChangeMany`, e.g. SpacingBox) edits.
   *
   * On Tailwind frames, probes candidate utility classes once per
   * `(stateId, adapterId, themeMode)` cache key, applies shorthand collapse /
   * atomic expansion via `applyUtilityEdits`, and re-reads the latest
   * `activeFrame.code` at commit time to avoid clobbering rapid edits.
   */
  const commitCssEdits = (
    updates: Array<{ styleKey: string; value: string | null }>,
  ) => {
    if (!activeFrame?.code || !activeElementId || !activeStateId || updates.length === 0) {
      return;
    }

    const canTryClass =
      isTailwindFrame &&
      !classListIsExpression &&
      updateElementClassName !== undefined &&
      updates.every(({ styleKey }) => {
        const inlineOwns = styleEntries?.[styleKey] !== undefined;
        const classOwns = classEntries[styleKey] !== undefined;
        return (
          !inlineOwns &&
          (classOwns || elementClassName.trim() !== "") &&
          isWritableAsClass(styleKey)
        );
      });

    if (!canTryClass) {
      writeInlineStylesMany(updates);
      return;
    }

    const styleKeys = updates.map((u) => u.styleKey);
    const candidates = candidatesForStyleKeys(styleKeys);
    if (candidates.length === 0) {
      writeInlineStylesMany(updates);
      return;
    }

    const targetStateId = activeStateId;
    const targetElementId = activeElementId;
    const cacheKey = `${targetStateId}|${activeAdapter.id}|${themeMode}`;
    const seq = ++cssEditSeqRef.current;

    const commitWithProbed = (probed: Record<string, Record<string, string>>): boolean => {
      // Drop stale async completions if the user switched elements/states or issued a newer edit.
      const latest = latestFrameRef.current;
      if (
        cssEditSeqRef.current !== seq ||
        latest.stateId !== targetStateId ||
        latest.elementId !== targetElementId ||
        !latest.code ||
        !latest.frameId
      ) {
        return true;
      }

      const baseline = probed[BASELINE_PROBE];
      if (!baseline) return false;

      const resolved = candidates
        .map((className) => ({
          className,
          sets: diffAgainstBaseline(probed[className], baseline, className),
        }))
        .filter((c) => Object.keys(c.sets).length > 0);

      const nextClassName = applyUtilityEdits(
        updates.map(({ styleKey, value }) => ({
          styleKey,
          value: value === "" ? null : value,
        })),
        {
          className: latest.className,
          resolved,
          current: latest.currentClassSets,
        },
      );
      if (nextClassName === null) return false;

      const newCode = updateElementClassName(
        latest.code,
        latest.elementId,
        latest.frameId,
        nextClassName,
      );
      if (!newCode) return false;
      updateStateCode(targetStateId, newCode);
      return true;
    };

    const cached = probeCacheRef.current.get(cacheKey);
    const needed = [BASELINE_PROBE, ...candidates];
    const missing = cached ? needed.filter((cls) => cached[cls] === undefined) : needed;

    if (cached && missing.length === 0) {
      if (!commitWithProbed(cached)) {
        writeInlineStylesMany(updates);
      }
      return;
    }

    void (async () => {
      try {
        const reading = await probeFrame({
          stateId: targetStateId,
          properties: PANEL_CSS_NAMES,
          probeClasses: missing,
        });
        const merged = {
          ...(probeCacheRef.current.get(cacheKey) ?? {}),
          ...reading.probed,
        };
        probeCacheRef.current.set(cacheKey, merged);
        if (commitWithProbed(merged)) return;
      } catch {
        // Fall back to inline styles if the frame detached or the probe timed out.
      }
      // Only fall back to inline styles if this edit is still the latest for the same element.
      const latest = latestFrameRef.current;
      if (
        cssEditSeqRef.current === seq &&
        latest.stateId === targetStateId &&
        latest.elementId === targetElementId
      ) {
        writeInlineStylesMany(updates);
      }
    })();
  };

  const handleCssChange = (styleKey: string, value: string) => {
    commitCssEdits([{ styleKey, value: value === "" ? null : value }]);
  };

  const handleCssChangeMany = (
    updates: Array<{ styleKey: string; value: string | null }>,
  ) => {
    commitCssEdits(updates);
  };

  const handleElementClassNameChange = (nextClassName: string) => {
    if (!activeFrame?.code || !activeElementId || !activeStateId) return;
    const newCode = updateElementClassName(
      activeFrame.code,
      activeElementId,
      activeFrame.id,
      nextClassName,
    );
    if (newCode) updateStateCode(activeStateId, newCode);
  };

  // Chains prop updates onto one working string so axis edits (`pt` + `pb`) commit atomically.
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

  // If a dot-qualified name (`<RadixUI.Flex>`) misses, retry with the namespace prefix stripped.
  const componentsByTag = getComponentsByTagIndex(activeAdapter);
  const findDef = (tagName: string) =>
    componentsByTag.get(tagName) ?? componentsByTag.get(normalizeTagKey(tagName));
  const componentDef =
    findDef(name) ??
    (name.includes(".")
      ? findDef(name.substring(name.indexOf(".") + 1))
      : undefined);
  const isNativeElement = !componentDef && isNativeHtmlTag(name);
  const reactFallback: PropSchema[] = [
    { name: "children", type: "expression", label: "Content" },
    { name: "className", type: "string", label: "Class Name" },
    { name: "style", type: "expression", label: "Style Object" },
  ];
  const vueFallback: PropSchema[] = [
    { name: "class", type: "string", label: "Class" },
  ];
  // Force Vue fallback for Vue projects because starter YAML templates emit React fallbackProps.
  const fallback: PropSchema[] =
    framework === "vue"
      ? vueFallback
      : activeAdapter.fallbackProps?.length
        ? activeAdapter.fallbackProps
        : reactFallback;
  const baseFields = componentDef?.props.length
    ? componentDef.props
    : isNativeElement
      ? getNativeHtmlProps(name, framework)
      : fallback;

  // Include any props already present in the AST even if absent from the schema.
  const allProps = [...baseFields];
  Object.keys(props).forEach((existingPropName) => {
    if (existingPropName === "data-pid") return;
    if (!allProps.find((p) => p.name === existingPropName)) {
      allProps.push({
        name: existingPropName,
        type: props[existingPropName].type,
        label: existingPropName,
      });
    }
  });

  // Hide spacing props (edited in SpacingBox) and `style` (edited in CSS sections below).
  const absorbedSpacingSchemas = allProps.filter(isAbsorbedSpacingSchema);
  const visibleProps = allProps.filter(
    (p) => !isAbsorbedSpacingSchema(p) && p.name !== "style",
  );

  // Show the Props / Attributes section for components, native HTML elements,
  // and any element that already has AST attributes.
  const showProps =
    !!componentDef ||
    isNativeElement ||
    /^[A-Z]/.test(name) ||
    (framework === "vue" && name.includes("-")) ||
    visibleProps.length > 0;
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
        {headerAction}
      </InspectorHeader>

      <Stack padding={4} gap={4}>
        {showProps && (
          <SectionHeader
            title={isNativeElement ? "Attributes" : "Props"}
            description={
              isNativeElement
                ? "HTML attributes on this element."
                : "Component properties from the design system."
            }
            first
          />
        )}
        {showProps &&
          visibleProps.map((propConfig) => {
            const propData = props[propConfig.name];
            const currentValue = propData ? String(propData.value) : "";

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

            // Schema option values may be bare YAML scalars; coerce to strings for the picker.
            const resolvedOptions: { label: string; value: string }[] | null =
              propConfig.options
                ? propConfig.options.map((opt) => ({
                    label: opt.label,
                    value: String(opt.value),
                  }))
                : null;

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

            const isResponsiveCandidate =
              propConfig.responsive === true &&
              propConfig.type !== "boolean" &&
              propConfig.type !== "icon" &&
              propConfig.type !== "expression";
            const breakpointTokens = activeAdapter.tokens?.breakpoints ?? [];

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
                action={
                  propData !== undefined ? (
                    <IconButton
                      size="sm"
                      label={`Remove ${propConfig.name}`}
                      onClick={() => handlePropClear(propConfig.name)}
                    >
                      ×
                    </IconButton>
                  ) : undefined
                }
              >
                {propConfig.type === "boolean" ||
                propData?.type === "boolean" ? (
                  <Select
                    value={currentValue}
                    onChange={(e) => {
                      if (e.target.value === "") {
                        handlePropClear(propConfig.name);
                        return;
                      }
                      handlePropChange(
                        propConfig.name,
                        e.target.value,
                        "boolean",
                      );
                    }}
                  >
                    <option value="">Not set</option>
                    <option value="true">True</option>
                    <option value="false">False</option>
                  </Select>
                ) : isResponsiveCandidate &&
                  breakpointTokens.length > 0 &&
                  framework !== "vue" ? (
                  // ResponsivePropEditor emits JSX object literals (`{initial: "4", md: "8"}`),
                  // so Vue falls through to the scalar picker.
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
        {showProps && (
          <AddPropControl
            key={activeElementId}
            framework={framework}
            isNativeElement={isNativeElement}
            existingPropNames={Object.keys(props)}
            onAdd={(propName, propVal, propType) =>
              handlePropChange(propName, propVal, propType)
            }
          />
        )}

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
            const declaredDisplay = declaredEntries.display
              ? unquoteStyleValueSource(declaredEntries.display).trim()
              : "";
            const effectiveDisplay =
              declaredDisplay || (computedValues["display"] || "block").trim();
            return CSS_PROPERTY_GROUPS.map((group) => {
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
                        // Only show the class chip when no inline style overrides the property.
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
        {/* Interactive Classes & Variants editor (respecting dynamic class expressions). */}
        {isTailwindFrame && (
          <VariantClassesEditor
            key={activeElementId}
            classValue={elementClassName}
            passthroughTokens={parsedClasses.passthrough}
            classListIsExpression={classListIsExpression}
            framework={framework}
            onChangeClassName={handleElementClassNameChange}
          />
        )}
      </Stack>
    </InspectorPanel>
  );
};

const ADD_PROP_TYPES: ReadonlyArray<{
  value: "string" | "boolean" | "number" | "expression";
  label: string;
}> = [
  { value: "string", label: "String" },
  { value: "boolean", label: "Boolean" },
  { value: "number", label: "Number" },
  { value: "expression", label: "Expr" },
];

const VALID_PROP_NAME_RE = /^[A-Za-z_:@][A-Za-z0-9_.:-]*$/;

const AddPropControl: React.FC<{
  framework: "react" | "vue";
  isNativeElement: boolean;
  existingPropNames: string[];
  onAdd: (
    name: string,
    value: string,
    type: "string" | "boolean" | "number" | "expression",
  ) => void;
}> = ({ framework, isNativeElement, existingPropNames, onAdd }) => {
  const [open, setOpen] = useState(false);
  const [propName, setPropName] = useState("");
  const [propType, setPropType] = useState<
    "string" | "boolean" | "number" | "expression"
  >("string");
  const [propValue, setPropValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const formRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const suggestions = useMemo(() => {
    const existing = new Set(existingPropNames);
    const q = propName.trim().toLowerCase();
    return getPropNameSuggestions(framework)
      .filter((s) => !existing.has(s) && (!q || s.toLowerCase().includes(q)))
      .slice(0, 6);
  }, [framework, existingPropNames, propName]);

  const reset = () => {
    setOpen(false);
    setPropName("");
    setPropType("string");
    setPropValue("");
    setError(null);
  };

  const handleSubmit = () => {
    const name = propName.trim();
    if (!name) {
      setError("Enter a prop name.");
      return;
    }
    if (!VALID_PROP_NAME_RE.test(name)) {
      setError("Invalid attribute/prop name.");
      return;
    }
    if (propType === "number" && (propValue.trim() === "" || isNaN(Number(propValue)))) {
      setError("Enter a valid number.");
      return;
    }
    if (propType === "expression") {
      // Synchronous parse + BANNED_GLOBALS check before writing to AST (Red-Team Amendment #2).
      const check = validateJsxExpression(propValue, framework);
      if (!check.ok) {
        setError(check.error);
        return;
      }
    }
    const finalValue =
      propType === "boolean" ? (propValue === "false" ? "false" : "true") : propValue;
    onAdd(name, finalValue, propType);
    reset();
  };

  if (!open) {
    return (
      <Row>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => setOpen(true)}
        >
          + Add {isNativeElement ? "attribute" : "prop"}
        </Button>
      </Row>
    );
  }

  return (
    <div ref={formRef}>
      <Stack gap={2} paddingY={1}>
      <PropertyRow label={isNativeElement ? "Attribute name" : "Prop name"}>
        <InspectorInput
          autoFocus
          placeholder="e.g. aria-label, data-testid"
          value={propName}
          onChange={(e) => {
            setPropName(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              handleSubmit();
            } else if (e.key === "Escape") {
              reset();
            }
          }}
        />
        {suggestions.length > 0 && (
          <ChipRow>
            {suggestions.map((s) => (
              <TokenChip
                key={s}
                onClick={() => {
                  setPropName(s);
                  setError(null);
                }}
              >
                {s}
              </TokenChip>
            ))}
          </ChipRow>
        )}
      </PropertyRow>

      <PropertyRow label="Type">
        <OptionChips
          value={propType}
          options={ADD_PROP_TYPES}
          onChange={(v) => {
            const nextType = v as "string" | "boolean" | "number" | "expression";
            setPropType(nextType);
            setPropValue(nextType === "boolean" ? "true" : "");
            setError(null);
          }}
        />
      </PropertyRow>

      <PropertyRow label="Value">
        {propType === "boolean" ? (
          <Select
            value={propValue || "true"}
            onChange={(e) => setPropValue(e.target.value)}
          >
            <option value="true">True</option>
            <option value="false">False</option>
          </Select>
        ) : (
          <InspectorInput
            placeholder={
              propType === "expression"
                ? "e.g. items.length"
                : propType === "number"
                  ? "e.g. 0"
                  : "Value..."
            }
            value={propValue}
            onChange={(e) => {
              setPropValue(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleSubmit();
              } else if (e.key === "Escape") {
                reset();
              }
            }}
          />
        )}
      </PropertyRow>

      {error && (
        <Text size="xs" tone="error">
          {error}
        </Text>
      )}

      <Row gap={1.5}>
        <Button size="sm" variant="primary" onClick={handleSubmit}>
          Add
        </Button>
        <Button size="sm" variant="secondary" onClick={reset}>
          Cancel
        </Button>
      </Row>
      </Stack>
    </div>
  );
};

const VARIANT_PREFIXES = [
  "hover:",
  "focus:",
  "active:",
  "sm:",
  "md:",
  "lg:",
  "dark:",
] as const;

const VariantClassesEditor: React.FC<{
  classValue: string;
  passthroughTokens: readonly ClassToken[];
  classListIsExpression: boolean;
  framework: "react" | "vue";
  onChangeClassName: (nextClassName: string) => void;
}> = ({
  classValue,
  passthroughTokens,
  classListIsExpression,
  framework,
  onChangeClassName,
}) => {
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const [addDraft, setAddDraft] = useState("");

  const allTokens = useMemo(
    () => classValue.split(/\s+/).filter(Boolean),
    [classValue],
  );

  // Split draft into variant prefix chain (e.g. "md:hover:") and utility query ("bg-").
  const { prefixPart, queryPart } = useMemo(() => {
    const trimmed = addDraft.trim();
    const lastColon = trimmed.lastIndexOf(":");
    if (lastColon === -1) return { prefixPart: "", queryPart: trimmed };
    return {
      prefixPart: trimmed.slice(0, lastColon + 1),
      queryPart: trimmed.slice(lastColon + 1),
    };
  }, [addDraft]);

  const classSuggestions = useMemo(() => {
    const q = queryPart.toLowerCase();
    if (!q) return [];
    const prefixMatches: string[] = [];
    const includesMatches: string[] = [];
    for (const cls of ALL_CLASSES) {
      if (cls.startsWith(q)) prefixMatches.push(cls);
      else if (cls.includes(q)) includesMatches.push(cls);
      if (prefixMatches.length >= 8) break;
    }
    return [...prefixMatches, ...includesMatches].slice(0, 8);
  }, [queryPart]);

  const removeTokenAt = (index: number) => {
    const next = allTokens.filter((_, i) => i !== index).join(" ");
    onChangeClassName(next);
  };

  const commitEditAt = (index: number) => {
    const cleaned = editDraft.trim().replace(/\s+/g, " ");
    setEditingIndex(null);
    setEditDraft("");
    if (!cleaned) {
      removeTokenAt(index);
      return;
    }
    const next = allTokens
      .map((tok, i) => (i === index ? cleaned : tok))
      .join(" ");
    onChangeClassName(next);
  };

  const commitAdd = (rawValue?: string) => {
    const val = (rawValue ?? addDraft).trim();
    if (!val) {
      setAdding(false);
      setAddDraft("");
      return;
    }
    const incoming = val.split(/\s+/).filter(Boolean);
    const merged = [...allTokens];
    for (const tok of incoming) {
      if (!merged.includes(tok)) merged.push(tok);
    }
    onChangeClassName(merged.join(" "));
    setAddDraft("");
    setAdding(false);
  };

  const toggleVariantPrefix = (prefix: string) => {
    if (addDraft.startsWith(prefix)) {
      setAddDraft(addDraft.slice(prefix.length));
    } else {
      setAddDraft(`${prefix}${addDraft}`);
    }
  };

  if (classListIsExpression) {
    return (
      <Stack paddingY={3} gap={1}>
        <SectionHeader
          title="Classes & Variants"
          description={
            framework === "vue"
              ? "This element's :class binding is a dynamic expression — edit classes in code."
              : "This element's className is a dynamic expression — edit classes in code."
          }
        />
      </Stack>
    );
  }

  return (
    <Stack paddingY={3} gap={2}>
      <SectionHeader
        title="Classes & Variants"
        description="Variant classes (hover:, md:, dark:) apply when defined in your design system's CSS."
      />
      {passthroughTokens.length > 0 && (
        <ChipRow>
          {passthroughTokens.map((token) =>
            editingIndex === token.index ? (
              <InspectorInput
                key={token.index}
                autoFocus
                value={editDraft}
                onChange={(e) => setEditDraft(e.target.value)}
                onBlur={() => commitEditAt(token.index)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitEditAt(token.index);
                  } else if (e.key === "Escape") {
                    setEditingIndex(null);
                    setEditDraft("");
                  }
                }}
              />
            ) : (
              <Row key={token.index} gap={0.5} align="center">
                <TokenChip
                  title={`Applies when: ${token.variants.join(", ")} (click to edit)`}
                  onClick={() => {
                    setEditingIndex(token.index);
                    setEditDraft(token.raw);
                  }}
                >
                  {token.raw}
                </TokenChip>
                <IconButton
                  size="sm"
                  label={`Remove ${token.raw}`}
                  onClick={() => removeTokenAt(token.index)}
                >
                  ×
                </IconButton>
              </Row>
            ),
          )}
        </ChipRow>
      )}

      {adding ? (
        <Stack gap={1.5}>
          <ChipRow>
            {VARIANT_PREFIXES.map((prefix) => (
              <TokenChip
                key={prefix}
                active={addDraft.startsWith(prefix)}
                onClick={() => toggleVariantPrefix(prefix)}
              >
                {prefix}
              </TokenChip>
            ))}
          </ChipRow>
          <InspectorInput
            autoFocus
            placeholder="e.g. hover:bg-blue-500, md:flex"
            value={addDraft}
            onChange={(e) => setAddDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitAdd();
              } else if (e.key === "Escape") {
                setAdding(false);
                setAddDraft("");
              }
            }}
          />
          {classSuggestions.length > 0 && (
            <ChipRow>
              {classSuggestions.map((cls) => {
                const full = `${prefixPart}${cls}`;
                return (
                  <TokenChip key={full} onClick={() => commitAdd(full)}>
                    {full}
                  </TokenChip>
                );
              })}
            </ChipRow>
          )}
          <Row gap={1.5}>
            <Button size="sm" variant="primary" onClick={() => commitAdd()}>
              Add
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setAdding(false);
                setAddDraft("");
              }}
            >
              Cancel
            </Button>
          </Row>
        </Stack>
      ) : (
        <Row>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setAdding(true)}
          >
            + Add class
          </Button>
        </Row>
      )}
    </Stack>
  );
};

interface CssPropertyRowProps {
  def: CssPropertyDef;
  declaredSrc: string | undefined;
  computedValue: string;
  aliasName: string | null;
  /** Utility class this row's value was read from, when not declared inline. */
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

  useEffect(() => {
    setDraft(declared);
  }, [declared]);

  const commit = (value: string) => {
    setDraft(value);
    onChange(def.styleKey, value);
  };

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
            title={`Set by the \`${sourceClassName}\` class. Editing this updates the utility class or writes an inline style override.`}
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

// Project-wide frame defaults shown when no element is selected.
// Empty color string means no override (distinct from explicit `#ffffff`).
interface FrameAppearancePanelProps {
  frameBorderColor: string;
  onChangeBorderColor: (value: string) => void;
  frameBackground: string;
  onChangeBackground: (value: string) => void;
  colorTokens: ColorToken[];
  disabled: boolean;
  componentOptions: { label: string; tagName: string }[];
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
  /** Compact inline layout for the sidebar Details card (omits outer panel chrome). */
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

const DefaultChip: React.FC = () => <Badge>Default</Badge>;

// Custom popover select so the "Default" badge can render inside option rows.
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

// `value === ''` means no declared style matched; trigger shows "Custom…".
const TextStyleSelect: React.FC<{
  value: string;
  options: { id: string; label: string }[];
  /** Styles blocked for the current element; rendered dimmed with reason tooltips. */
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
  const matchesWorkspaceDefault = (workspaceDefault ?? "") === value;
  const isSavedWorkspaceDefault = !!value && matchesWorkspaceDefault;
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

// Proxies clicks from a swatch button to a hidden `<input type="color">` so empty
// state renders as a checkerboard instead of `#ffffff`.
const FrameColorRow: React.FC<{
  label: string;
  value: string;
  onChange: (value: string) => void;
  colorTokens?: ColorToken[];
}> = ({ label, value, onChange, colorTokens = [] }) => {
  const colorInputRef = React.useRef<HTMLInputElement>(null);
  const hasValue = value.trim().length > 0;
  const hex = cssColorToHex(value) || "#ffffff";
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

// Writes the token's name (e.g. "blue") on swatch click; raw hex uses the native picker or input.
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
 * Collapses to a scalar when only the base breakpoint is set; otherwise
 * serializes a JSX object literal (`{ initial: "4", md: "8" }`).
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

  const breakpointValues = useMemo<Record<string, BreakpointEntry>>(() => {
    if (currentType === "expression") {
      const parsed = parseBreakpointObject(currentValue);
      if (parsed) return parsed;
      // Non-breakpoint expression: place in the base tab.
      return baseName
        ? { [baseName]: { raw: currentValue, type: "expression" } }
        : {};
    }
    if (currentValue === "" || !baseName) return {};
    return { [baseName]: { raw: currentValue, type: currentType } };
  }, [currentValue, currentType, baseName]);

  const commit = (next: Record<string, BreakpointEntry>) => {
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
      const only = cleaned[baseName];
      if (only.type === "string") onChange(only.raw, "string");
      else onChange(only.raw, "expression");
      return;
    }
    onChange(serializeBreakpointObject(cleaned), "expression");
  };

  if (!baseName) {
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
