import React, { useState, useRef, useEffect } from 'react';
import type { Comment } from '../types';
import { Button, Divider, IconButton, PopoverSurface, Row, Stack, Text, Textarea } from '../ui';
import { CommentEntry } from '../ui/Chat/Comment';
import { runtimeConfig } from '../lib/runtimeConfig';

interface CommentThreadProps {
    elementId: string;
    stateId: string;
    elementName?: string;   // JSX component name, e.g. "Button", "Alert.Root"
    comments: Comment[];    // all comments for this element (root + replies)
    onClose: () => void;
    onAddComment: (text: string, parentId?: string) => void;
    onResolve: (commentId: string) => void;
}

// Local mode has one user, so every comment is theirs and the author line is noise.
const localMode = runtimeConfig().localMode;

function timeAgo(timestamp: number): string {
    const seconds = Math.floor((Date.now() - timestamp) / 1000);
    if (seconds < 60) return 'just now';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
}

export const CommentThread: React.FC<CommentThreadProps> = ({
    elementName,
    comments,
    onClose,
    onAddComment,
    onResolve,
}) => {
    const [newText, setNewText] = useState('');
    const [replyingTo, setReplyingTo] = useState<string | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const panelRef = useRef<HTMLElement>(null);

    const rootComments = comments
        .filter(c => !c.parentId)
        .sort((a, b) => a.timestamp - b.timestamp);

    const getReplies = (parentId: string) =>
        comments
            .filter(c => c.parentId === parentId)
            .sort((a, b) => a.timestamp - b.timestamp);

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        if (!newText.trim()) return;
        onAddComment(newText.trim(), replyingTo ?? undefined);
        setNewText('');
        setReplyingTo(null);
    };

    // Focus textarea when replying
    useEffect(() => {
        if (replyingTo) textareaRef.current?.focus();
    }, [replyingTo]);

    // Close on Escape
    useEffect(() => {
        const handler = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onClose();
        };
        window.addEventListener('keydown', handler);
        return () => window.removeEventListener('keydown', handler);
    }, [onClose]);

    // Swallow pinch-zoom and ctrl/cmd+wheel so gesturing on the popover
    // doesn't zoom the browser viewport. (React's onWheel is passive, so we
    // have to bind natively to preventDefault.)
    useEffect(() => {
        const el = panelRef.current;
        if (!el) return;
        const onWheel = (e: WheelEvent) => {
            if (e.ctrlKey || e.metaKey) e.preventDefault();
        };
        const onGesture = (e: Event) => e.preventDefault();
        el.addEventListener('wheel', onWheel, { passive: false });
        el.addEventListener('gesturestart', onGesture);
        el.addEventListener('gesturechange', onGesture);
        el.addEventListener('gestureend', onGesture);
        return () => {
            el.removeEventListener('wheel', onWheel);
            el.removeEventListener('gesturestart', onGesture);
            el.removeEventListener('gesturechange', onGesture);
            el.removeEventListener('gestureend', onGesture);
        };
    }, []);

    // Close on click outside
    useEffect(() => {
        const handler = (e: MouseEvent) => {
            if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
                onClose();
            }
        };
        // Delay to avoid the opening click triggering close
        const timer = setTimeout(() => {
            window.addEventListener('mousedown', handler);
        }, 0);
        return () => {
            clearTimeout(timer);
            window.removeEventListener('mousedown', handler);
        };
    }, [onClose]);

    return (
        <Stack ref={panelRef} onClick={e => e.stopPropagation()}>
            <PopoverSurface flush width={300}>
                <Stack maxHeight={400}>
                    <Row justify="between" paddingY={2} paddingX={3}>
                        <Text size="xs" weight="semibold">Comment on {elementName || 'element'}</Text>
                        <IconButton size="sm" label="Close" onClick={onClose}>
                            &times;
                        </IconButton>
                    </Row>
                    <Divider />

                    <Stack grow scroll paddingY={2} paddingX={3} gap={3}>
                        {rootComments.length === 0 && (
                            <Stack paddingY={2}>
                                <Text as="p" size="sm" tone="secondary" align="center">
                                    No comments yet. Add one below.
                                </Text>
                            </Stack>
                        )}
                        {rootComments.map(root => (
                            <div key={root.id}>
                                <CommentEntry
                                    author={localMode ? null : root.author}
                                    time={timeAgo(root.timestamp)}
                                    actions={
                                        <>
                                            <Button variant="link" size="sm" onClick={() => setReplyingTo(root.id)}>
                                                Reply
                                            </Button>
                                            {!root.resolved && (
                                                <Button variant="link" size="sm" onClick={() => onResolve(root.id)}>
                                                    Resolve
                                                </Button>
                                            )}
                                        </>
                                    }
                                >
                                    {root.text}
                                </CommentEntry>
                                {getReplies(root.id).map(reply => (
                                    <CommentEntry
                                        key={reply.id}
                                        variant="reply"
                                        author={localMode ? null : reply.author}
                                        time={timeAgo(reply.timestamp)}
                                    >
                                        {reply.text}
                                    </CommentEntry>
                                ))}
                            </div>
                        ))}
                    </Stack>

                    <Divider />
                    <Stack as="form" onSubmit={handleSubmit} paddingY={2} paddingX={3} gap={1.5}>
                        {replyingTo && (
                            <Row justify="between">
                                <Text size="2xs" tone="secondary">Replying to comment...</Text>
                                <Button variant="link" size="sm" onClick={() => setReplyingTo(null)}>Cancel</Button>
                            </Row>
                        )}
                        <Textarea
                            ref={textareaRef}
                            size="sm"
                            rows={2}
                            placeholder={replyingTo ? 'Write a reply...' : 'Add a comment...'}
                            value={newText}
                            onChange={e => setNewText(e.target.value)}
                            onKeyDown={e => {
                                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                                    e.preventDefault();
                                    handleSubmit(e);
                                }
                            }}
                        />
                        <Button type="submit" size="sm" fullWidth>
                            {replyingTo ? 'Reply' : 'Comment'}
                        </Button>
                    </Stack>
                </Stack>
            </PopoverSurface>
        </Stack>
    );
};
