import React, { useEffect, useMemo, useRef } from 'react';
import {
    DndContext,
    closestCenter,
    KeyboardSensor,
    PointerSensor,
    useSensor,
    useSensors,
    DragEndEvent,
} from '@dnd-kit/core';
import {
    SortableContext,
    sortableKeyboardCoordinates,
    verticalListSortingStrategy,
    useSortable
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { CodeIcon, BoxIcon, TextIcon, Component1Icon } from '@radix-ui/react-icons';
import { getElementTree as reactGetElementTree, moveElement as reactMoveElement, moveElements as reactMoveElements, ElementTreeItem, getPidForElementId as reactGetPidForElementId, getElementIdForPid as reactGetElementIdForPid } from '../utils/astUtils';
import { getElementTree as vueGetElementTree, moveElement as vueMoveElement, moveElements as vueMoveElements, getPidForElementId as vueGetPidForElementId, getElementIdForPid as vueGetElementIdForPid } from '../utils/vueAstUtils';
import { isTextTag } from '../utils/textRoles';
import { useParseError } from '../utils/parseErrorStore';
import { ParseErrorNotice } from './ParseErrorNotice';
import { Stack } from '../ui/Stack/Stack';
import { Text } from '../ui/Text/Text';
import { PanelArea, TreeRow } from '../ui/Editor/Panels';

interface FlatLayerItem {
    id: string;
    name: string;
    depth: number;
    isLeaf: boolean;
}

const flattenTree = (nodes: ElementTreeItem[], depth: number = 0): FlatLayerItem[] => {
    let result: FlatLayerItem[] = [];
    for (const node of nodes) {
        result.push({
            id: node.id,
            name: node.name,
            depth,
            isLeaf: node.children.length === 0
        });
        if (node.children.length > 0) {
            result = result.concat(flattenTree(node.children, depth + 1));
        }
    }
    return result;
};

interface SortableLayerItemProps {
    item: FlatLayerItem;
    isActive: boolean;
    onClick: (e: React.MouseEvent) => void;
    registerRow: (id: string, node: HTMLDivElement | null) => void;
}

const SortableLayerItem: React.FC<SortableLayerItemProps> = ({ item, isActive, onClick, registerRow }) => {
    const {
        attributes,
        listeners,
        setNodeRef,
        transform,
        transition,
    } = useSortable({ id: item.id });

    const mergedRef = (node: HTMLDivElement | null) => {
        setNodeRef(node);
        registerRow(item.id, node);
    };

    let Icon = BoxIcon;
    if (item.name === 'Container' || item.name === 'Flex' || item.name === 'Box' || item.name === 'Section' || item.name === 'Card') {
        Icon = Component1Icon;
    } else if (item.name === 'Text' || item.name === 'Heading' || isTextTag(item.name)) {
        Icon = TextIcon;
    } else if (item.name.includes('.')) {
        Icon = CodeIcon; // e.g. TextField.Root
    }

    return (
        <TreeRow
            ref={mergedRef}
            style={{ transform: CSS.Transform.toString(transform), transition }}
            active={isActive}
            depth={item.depth}
            onClick={onClick}
            handleProps={{ ...attributes, ...listeners }}
            icon={<Icon width={14} height={14} />}
        >
            {item.name}
        </TreeRow>
    );
};

interface LayersPanelProps {
    code: string;
    // Full code with data-pid attributes intact. The displayed `code` is
    // pid-stripped (the editor and user never see pids), but drag-reorders
    // need them to remap selection across the move. Writing the move result
    // back via `onFullCodeChange` skips the stripped-edit merge path, which
    // would otherwise wipe pids on the moved subtree.
    fullCode: string;
    stateId: string;
    selectedElementIds: string[];
    setSelectedElementIds: (ids: string[]) => void;
    activeElementId: string | null;
    setActiveElementId: (id: string | null) => void;
    toggleElementSelection: (id: string) => void;
    onFullCodeChange: (newFullCode: string) => void;
    framework?: 'react' | 'vue';
}

export const LayersPanel: React.FC<LayersPanelProps> = ({ code, fullCode, stateId, selectedElementIds, setSelectedElementIds, activeElementId, setActiveElementId, toggleElementSelection, onFullCodeChange, framework = 'react' }) => {
    // Tree + reorder writers + pid lookups all dispatch via framework. Single
    // framework per state, so this stays stable across the panel lifetime.
    const getElementTree = framework === 'vue' ? vueGetElementTree : reactGetElementTree;
    const getPidForElementId = framework === 'vue' ? vueGetPidForElementId : reactGetPidForElementId;
    const getElementIdForPid = framework === 'vue' ? vueGetElementIdForPid : reactGetElementIdForPid;
    const moveElement = framework === 'vue' ? vueMoveElement : reactMoveElement;
    const moveElements = framework === 'vue' ? vueMoveElements : reactMoveElements;
    const sensors = useSensors(
        useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
        useSensor(KeyboardSensor, {
            coordinateGetter: sortableKeyboardCoordinates,
        })
    );

    const items = useMemo(() => {
        const tree = getElementTree(code, stateId);
        return flattenTree(tree);
    }, [code, stateId, getElementTree]);

    const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
    const registerRow = (id: string, node: HTMLDivElement | null) => {
        if (node) rowRefs.current.set(id, node);
        else rowRefs.current.delete(id);
    };

    useEffect(() => {
        if (!activeElementId) return;
        const node = rowRefs.current.get(activeElementId);
        if (node) node.scrollIntoView({ block: 'nearest' });
    }, [activeElementId]);

    const handleDragEnd = (event: DragEndEvent) => {
        const { active, over } = event;

        if (over && active.id !== over.id) {
            const oldIndex = items.findIndex(item => item.id === active.id);
            const newIndex = items.findIndex(item => item.id === over.id);

            if (oldIndex !== -1 && newIndex !== -1) {
                // If moving item up, place it before the target. If moving down, place it after.
                const position = newIndex < oldIndex ? 'before' : 'after';
                const activeId = active.id as string;
                const overId = over.id as string;

                // Multi-select drag: if the grabbed row is part of the selection
                // and there's more than one selected, drop the whole selection at
                // the target. Grabbing an unselected row keeps the single-element
                // path so users can still move one thing without losing selection.
                if (selectedElementIds.length > 1 && selectedElementIds.includes(activeId)) {
                    const result = moveElements(fullCode, selectedElementIds, overId, position, stateId);
                    if (result) {
                        setSelectedElementIds(result.selectedIds);
                        onFullCodeChange(result.code);
                    }
                    return;
                }

                // Run the move on the pid-bearing full code so pids survive and
                // selection can be remapped. (The displayed `code` has pids
                // stripped for the editor; element IDs are positional and
                // identical across stripped/full, so active.id/over.id are valid
                // in either.)
                const newFullCode = moveElement(fullCode, activeId, overId, position, stateId);
                if (newFullCode) {
                    // Element IDs are traversal-ordered and shift with the move;
                    // remap selection via persistent data-pids so it tracks the
                    // same JSX elements. See Canvas.tsx:finishDrag for the same
                    // pattern on pointer-drag.
                    if (selectedElementIds.length > 0) {
                        const remapped: string[] = [];
                        for (const oldId of selectedElementIds) {
                            const pid = getPidForElementId(fullCode, oldId, stateId);
                            if (!pid) continue;
                            const nextId = getElementIdForPid(newFullCode, pid, stateId);
                            if (nextId) remapped.push(nextId);
                        }
                        const changed = remapped.length !== selectedElementIds.length
                            || remapped.some((id, i) => id !== selectedElementIds[i]);
                        if (changed) setSelectedElementIds(remapped);
                    }
                    onFullCodeChange(newFullCode);
                }
            }
        }
    };

    const parseError = useParseError(stateId);

    if (items.length === 0) {
        if (parseError) {
            return (
                <Stack padding={3}>
                    <ParseErrorNotice
                        error={parseError}
                        preamble="Fix the syntax error to see your layers."
                        compact
                    />
                </Stack>
            );
        }
        return (
            <Stack padding={5}>
                <Text size="sm" tone="tertiary" align="center">No elements found.</Text>
            </Stack>
        );
    }

    if (parseError) {
        return (
            <PanelArea recessed scroll={false}>
                <Stack padding={3}>
                    <ParseErrorNotice
                        error={parseError}
                        preamble="Layers show the last version that parsed. Fix the syntax error to keep editing."
                        compact
                    />
                </Stack>
                <PanelArea dimmed>
                    <DndContext
                        sensors={sensors}
                        collisionDetection={closestCenter}
                        onDragEnd={handleDragEnd}
                    >
                        <SortableContext
                            items={items.map(item => item.id)}
                            strategy={verticalListSortingStrategy}
                        >
                            <Stack>
                                {items.map(item => (
                                    <SortableLayerItem
                                        key={item.id}
                                        item={item}
                                        isActive={selectedElementIds.includes(item.id)}
                                        registerRow={registerRow}
                                        onClick={(e) => {
                                            if (e.shiftKey) toggleElementSelection(item.id);
                                            else setActiveElementId(item.id);
                                        }}
                                    />
                                ))}
                            </Stack>
                        </SortableContext>
                    </DndContext>
                </PanelArea>
            </PanelArea>
        );
    }

    return (
        <PanelArea recessed>
            <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragEnd={handleDragEnd}
            >
                <SortableContext
                    items={items.map(item => item.id)}
                    strategy={verticalListSortingStrategy}
                >
                    <Stack>
                        {items.map(item => (
                            <SortableLayerItem
                                key={item.id}
                                item={item}
                                isActive={selectedElementIds.includes(item.id)}
                                registerRow={registerRow}
                                onClick={(e) => {
                                    if (e.shiftKey) toggleElementSelection(item.id);
                                    else setActiveElementId(item.id);
                                }}
                            />
                        ))}
                    </Stack>
                </SortableContext>
            </DndContext>
        </PanelArea>
    );
};
