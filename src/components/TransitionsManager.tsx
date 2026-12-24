import React, { useState } from 'react';
import { useProject } from '../store/ProjectContext';
import { Row, Stack } from '../ui/Stack/Stack';
import { Text } from '../ui/Text/Text';
import { Button, IconButton } from '../ui/Button/Button';
import { FieldLabel, Input, Select } from '../ui/Field/Field';
import { Card } from '../ui/Card/Card';
import { PanelFooter } from '../ui/Editor/Panels';

export const TransitionsManager: React.FC<{ showTransitions: boolean; onToggleTransitions: () => void }> = ({ showTransitions, onToggleTransitions }) => {
    const { projects, activeProjectId, addTransition, removeTransition } = useProject();
    const project = projects.find(b => b.id === activeProjectId);
    const [fromState, setFromState] = useState('');
    const [toState, setToState] = useState('');
    const [label, setLabel] = useState('');

    if (!project) return null;

    const stateName = (id: string) => project.states.find(s => s.id === id)?.name ?? id;

    const handleAdd = (e: React.FormEvent) => {
        e.preventDefault();
        if (!fromState || !toState || !label) return;

        addTransition({
            id: `t - ${Date.now()} `,
            fromStateId: fromState,
            toStateId: toState,
            label
        });
        setLabel('');
    };

    return (
        <Stack grow minHeight={0}>
            <Stack grow scroll padding={3} gap={2}>
                <Row justify="between">
                    <FieldLabel>Transitions</FieldLabel>
                    {project.transitions.length > 0 && (
                        <Button size="sm" onClick={onToggleTransitions}>
                            {showTransitions ? 'Hide transitions' : 'Show transitions'}
                        </Button>
                    )}
                </Row>
                <Stack gap={2}>
                    {project.transitions.map((t) => (
                        <Card key={t.id} tone="quiet" padding={2}>
                            <Row justify="between">
                                <Stack gap={1}>
                                    <Text size="base">
                                        <Text tone="secondary" weight="medium">{stateName(t.fromStateId)}</Text>
                                        {' '}<Text tone="tertiary">→</Text>{' '}
                                        <Text tone="secondary" weight="medium">{stateName(t.toStateId)}</Text>
                                    </Text>
                                    <Text size="xs" tone="accent">{t.label}</Text>
                                </Stack>
                                <IconButton size="sm" label="Remove transition" onClick={() => removeTransition(t.id)}>
                                    ×
                                </IconButton>
                            </Row>
                        </Card>
                    ))}
                    {project.transitions.length === 0 && (
                        <Text as="p" size="sm" tone="secondary">No transitions defined.</Text>
                    )}
                </Stack>
            </Stack>

            <PanelFooter onSubmit={handleAdd} direction="column">
                <Select
                    value={fromState}
                    onChange={(e) => setFromState(e.target.value)}
                >
                    <option value="">From State...</option>
                    {project.states.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                </Select>
                <Select
                    value={toState}
                    onChange={(e) => setToState(e.target.value)}
                >
                    <option value="">To State...</option>
                    {project.states.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                </Select>
                <Input
                    type="text"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder="Condition (e.g. 'on click')"
                />
                <Button type="submit" fullWidth>Add Transition</Button>
            </PanelFooter>
        </Stack>
    );
};
