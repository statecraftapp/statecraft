import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    applyUtilityEdit,
    applyUtilityEdits,
    type ResolvedCandidate,
} from '../../utils/tailwind/applyUtility';
import {
    diffAgainstBaseline,
    normalizeCssLength,
} from '../../utils/tailwind/classStyles';

const PADDING_CANDIDATES: ResolvedCandidate[] = [
    { className: 'p-0', sets: { paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px' } },
    { className: 'px-0', sets: { paddingLeft: '0px', paddingRight: '0px' } },
    { className: 'py-0', sets: { paddingTop: '0px', paddingBottom: '0px' } },
    { className: 'pt-0', sets: { paddingTop: '0px' } },
    { className: 'pr-0', sets: { paddingRight: '0px' } },
    { className: 'pb-0', sets: { paddingBottom: '0px' } },
    { className: 'pl-0', sets: { paddingLeft: '0px' } },
    { className: 'p-4', sets: { paddingTop: '16px', paddingRight: '16px', paddingBottom: '16px', paddingLeft: '16px' } },
    { className: 'px-4', sets: { paddingLeft: '16px', paddingRight: '16px' } },
    { className: 'py-4', sets: { paddingTop: '16px', paddingBottom: '16px' } },
    { className: 'pt-4', sets: { paddingTop: '16px' } },
    { className: 'pr-4', sets: { paddingRight: '16px' } },
    { className: 'pb-4', sets: { paddingBottom: '16px' } },
    { className: 'pl-4', sets: { paddingLeft: '16px' } },
    { className: 'p-6', sets: { paddingTop: '24px', paddingRight: '24px', paddingBottom: '24px', paddingLeft: '24px' } },
    { className: 'px-6', sets: { paddingLeft: '24px', paddingRight: '24px' } },
    { className: 'py-6', sets: { paddingTop: '24px', paddingBottom: '24px' } },
    { className: 'pt-6', sets: { paddingTop: '24px' } },
    { className: 'pr-6', sets: { paddingRight: '24px' } },
    { className: 'pb-6', sets: { paddingBottom: '24px' } },
    { className: 'pl-6', sets: { paddingLeft: '24px' } },
    { className: 'm-0', sets: { marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px' } },
    { className: 'm-4', sets: { marginTop: '16px', marginRight: '16px', marginBottom: '16px', marginLeft: '16px' } },
    { className: 'mx-4', sets: { marginLeft: '16px', marginRight: '16px' } },
    { className: 'my-4', sets: { marginTop: '16px', marginBottom: '16px' } },
    { className: 'mt-4', sets: { marginTop: '16px' } },
    { className: 'mb-4', sets: { marginBottom: '16px' } },
    { className: 'ml-4', sets: { marginLeft: '16px' } },
    { className: 'mr-4', sets: { marginRight: '16px' } },
];

describe('applyUtilityEdits', () => {
    it('collapses horizontal/vertical sides into px/py and all 4 equal sides into p-*', () => {
        const resAxis = applyUtilityEdits(
            [
                { styleKey: 'paddingLeft', value: '16px' },
                { styleKey: 'paddingRight', value: '16px' },
            ],
            {
                className: 'flex hover:bg-blue-500',
                resolved: PADDING_CANDIDATES,
                current: { flex: { display: 'flex' } },
            },
        );
        assert.equal(resAxis, 'flex hover:bg-blue-500 px-4');

        const resAll = applyUtilityEdits(
            [
                { styleKey: 'paddingTop', value: '16px' },
                { styleKey: 'paddingRight', value: '16px' },
                { styleKey: 'paddingBottom', value: '16px' },
                { styleKey: 'paddingLeft', value: '16px' },
            ],
            {
                className: 'flex',
                resolved: PADDING_CANDIDATES,
                current: { flex: { display: 'flex' } },
            },
        );
        assert.equal(resAll, 'flex p-4');
    });

    it('expands p-4 atomically when one side is edited (p-4 + pt-6 -> px-4 pt-6 pb-4)', () => {
        const res = applyUtilityEdits(
            [{ styleKey: 'paddingTop', value: '24px' }],
            {
                className: 'flex p-4 hover:opacity-80',
                resolved: PADDING_CANDIDATES,
                current: {
                    flex: { display: 'flex' },
                    'p-4': {
                        paddingTop: '16px',
                        paddingRight: '16px',
                        paddingBottom: '16px',
                        paddingLeft: '16px',
                    },
                },
            },
        );
        assert.equal(res, 'flex px-4 pt-6 pb-4 hover:opacity-80');
    });

    it('aborts shorthand expansion atomically if ANY residual side fails to resolve', () => {
        // Remove pb-4 from candidates so the residual bottom side cannot resolve.
        const incomplete = PADDING_CANDIDATES.filter((c) => c.className !== 'pb-4');
        const res = applyUtilityEdits(
            [{ styleKey: 'paddingTop', value: '24px' }],
            {
                className: 'flex p-4',
                resolved: incomplete,
                current: {
                    flex: { display: 'flex' },
                    'p-4': {
                        paddingTop: '16px',
                        paddingRight: '16px',
                        paddingBottom: '16px',
                        paddingLeft: '16px',
                    },
                },
            },
        );
        assert.equal(res, null);

        // Also aborts if the edited value itself (17px) has no utility candidate.
        const unresolvable = applyUtilityEdits(
            [{ styleKey: 'paddingTop', value: '17px' }],
            {
                className: 'flex p-4',
                resolved: PADDING_CANDIDATES,
                current: {
                    flex: { display: 'flex' },
                    'p-4': {
                        paddingTop: '16px',
                        paddingRight: '16px',
                        paddingBottom: '16px',
                        paddingLeft: '16px',
                    },
                },
            },
        );
        assert.equal(unresolvable, null);
    });

    it('normalizes rem to px before matching candidates', () => {
        assert.equal(normalizeCssLength('1rem'), '16px');
        assert.equal(normalizeCssLength('1.5rem'), '24px');
        assert.equal(normalizeCssLength('0'), '0px');
        assert.equal(normalizeCssLength('0rem'), '0px');

        const res = applyUtilityEdits(
            [
                { styleKey: 'marginLeft', value: '1rem' },
                { styleKey: 'marginRight', value: '1rem' },
            ],
            {
                className: 'block',
                resolved: PADDING_CANDIDATES,
                current: { block: { display: 'block' } },
            },
        );
        assert.equal(res, 'block mx-4');
    });

    it('recognizes 0px baseline-matching utilities (p-0, pt-0, m-0) in diffAgainstBaseline and applyUtilityEdits', () => {
        const baseline = {
            'padding-top': '0px',
            'padding-right': '0px',
            'padding-bottom': '0px',
            'padding-left': '0px',
            'margin-top': '0px',
        };
        const p0Diff = diffAgainstBaseline(baseline, baseline, 'p-0');
        assert.deepEqual(p0Diff, {
            paddingTop: '0px',
            paddingRight: '0px',
            paddingBottom: '0px',
            paddingLeft: '0px',
        });

        const pt0Diff = diffAgainstBaseline(baseline, baseline, 'pt-0');
        assert.deepEqual(pt0Diff, { paddingTop: '0px' });

        // Writing 0px across all padding sides resolves to p-0.
        const res = applyUtilityEdits(
            [
                { styleKey: 'paddingTop', value: '0' },
                { styleKey: 'paddingRight', value: '0px' },
                { styleKey: 'paddingBottom', value: '0rem' },
                { styleKey: 'paddingLeft', value: '0px' },
            ],
            {
                className: 'p-4',
                resolved: PADDING_CANDIDATES,
                current: {
                    'p-4': {
                        paddingTop: '16px',
                        paddingRight: '16px',
                        paddingBottom: '16px',
                        paddingLeft: '16px',
                    },
                },
            },
        );
        assert.equal(res, 'p-0');
    });

    it('clears spacing tokens cleanly when all sides are cleared', () => {
        const res = applyUtilityEdits(
            [
                { styleKey: 'paddingTop', value: null },
                { styleKey: 'paddingRight', value: null },
                { styleKey: 'paddingBottom', value: null },
                { styleKey: 'paddingLeft', value: null },
            ],
            {
                className: 'flex p-4 text-sm',
                resolved: PADDING_CANDIDATES,
                current: {
                    flex: { display: 'flex' },
                    'p-4': {
                        paddingTop: '16px',
                        paddingRight: '16px',
                        paddingBottom: '16px',
                        paddingLeft: '16px',
                    },
                },
            },
        );
        assert.equal(res, 'flex text-sm');
    });

    it('keeps applyUtilityEdit compatible for single-property edits', () => {
        const res = applyUtilityEdit(
            { styleKey: 'paddingTop', value: '1.5rem' },
            {
                className: 'flex pt-4',
                resolved: PADDING_CANDIDATES,
                current: {
                    flex: { display: 'flex' },
                    'pt-4': { paddingTop: '16px' },
                },
            },
        );
        assert.equal(res, 'flex pt-6');
    });
});
