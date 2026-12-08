import React from 'react';
import { CommentMarker } from '../ui/Chat/Comment';

interface CommentPinProps {
    number: number;
    x: number;
    y: number;
    isActive: boolean;
    onClick: (e: React.MouseEvent) => void;
}

export const CommentPin: React.FC<CommentPinProps> = ({ number, x, y, isActive, onClick }) => {
    return <CommentMarker number={number} x={x} y={y} active={isActive} onClick={onClick} />;
};
