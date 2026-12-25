import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    acquireCanvasMountSlot,
    MAX_CONCURRENT_CANVAS_BOOTS,
    MAX_CONCURRENT_OFFSCREEN_BOOTS,
    promoteCanvasMountSlot,
    setCanvasMountPriority,
    type Release,
} from '../../../canvas/canvasMountQueue';

const flushMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve));

test('visible requests jump ahead of queued offscreen requests', async () => {
    const releases: Release[] = [];
    const granted: string[] = [];

    try {
        // Fill all 4 visible slots.
        for (let i = 0; i < MAX_CONCURRENT_CANVAS_BOOTS; i++) {
            const rel = await acquireCanvasMountSlot('visible');
            releases.push(rel);
        }

        // Queue 2 offscreen requests first, then 2 visible requests.
        const o1 = acquireCanvasMountSlot('offscreen', 'o1').then((r) => { granted.push('o1'); releases.push(r); });
        const o2 = acquireCanvasMountSlot('offscreen', 'o2').then((r) => { granted.push('o2'); releases.push(r); });
        const v1 = acquireCanvasMountSlot('visible', 'v1').then((r) => { granted.push('v1'); releases.push(r); });
        const v2 = acquireCanvasMountSlot('visible', 'v2').then((r) => { granted.push('v2'); releases.push(r); });

        await flushMicrotasks();
        assert.deepEqual(granted, []);

        // Release 2 slots -> both visible waiters must jump ahead of o1/o2.
        releases.shift()!();
        releases.shift()!();
        await Promise.all([v1, v2]);
        await flushMicrotasks();
        assert.deepEqual(granted, ['v1', 'v2']);

        // Release 2 more slots -> now offscreen waiters trickle-boot.
        releases.shift()!();
        releases.shift()!();
        await Promise.all([o1, o2]);
        assert.deepEqual(granted, ['v1', 'v2', 'o1', 'o2']);
    } finally {
        while (releases.length > 0) releases.pop()!();
    }
});

test('offscreen boots are capped at MAX_CONCURRENT_OFFSCREEN_BOOTS leaving headroom for visible frames', async () => {
    const releases: Release[] = [];
    const granted: string[] = [];

    try {
        const o1 = acquireCanvasMountSlot('offscreen', 'o1').then((r) => { granted.push('o1'); releases.push(r); });
        const o2 = acquireCanvasMountSlot('offscreen', 'o2').then((r) => { granted.push('o2'); releases.push(r); });
        const o3 = acquireCanvasMountSlot('offscreen', 'o3').then((r) => { granted.push('o3'); releases.push(r); });
        const o4 = acquireCanvasMountSlot('offscreen', 'o4').then((r) => { granted.push('o4'); releases.push(r); });

        await Promise.all([o1, o2]);
        await flushMicrotasks();
        // Only 2 offscreen boots should be active concurrently.
        assert.equal(granted.length, MAX_CONCURRENT_OFFSCREEN_BOOTS);
        assert.deepEqual(granted, ['o1', 'o2']);

        // Incoming visible frames can immediately use the remaining 2 slots.
        const v1 = acquireCanvasMountSlot('visible', 'v1').then((r) => { granted.push('v1'); releases.push(r); });
        const v2 = acquireCanvasMountSlot('visible', 'v2').then((r) => { granted.push('v2'); releases.push(r); });
        await Promise.all([v1, v2]);
        assert.deepEqual(granted, ['o1', 'o2', 'v1', 'v2']);

        // Drain everything cleanly.
        while (releases.length > 0) releases.shift()!();
        await Promise.all([o3, o4]);
        assert.deepEqual(granted, ['o1', 'o2', 'v1', 'v2', 'o3', 'o4']);
    } finally {
        while (releases.length > 0) releases.pop()!();
    }
});

test('promoteCanvasMountSlot reorders queued waiters and immediately grants when headroom exists', async () => {
    const releases: Release[] = [];
    const granted: string[] = [];

    try {
        // Case 1: 2 offscreen active (at offscreen cap), 2 more offscreen queued.
        // Promoting o4 should immediately grant it into the reserved visible headroom!
        const o1 = acquireCanvasMountSlot('offscreen', 'o1').then((r) => { granted.push('o1'); releases.push(r); });
        const o2 = acquireCanvasMountSlot('offscreen', 'o2').then((r) => { granted.push('o2'); releases.push(r); });
        const o3 = acquireCanvasMountSlot('offscreen', 'o3').then((r) => { granted.push('o3'); releases.push(r); });
        const o4 = acquireCanvasMountSlot('offscreen', 'o4').then((r) => { granted.push('o4'); releases.push(r); });
        await Promise.all([o1, o2]);
        await flushMicrotasks();
        assert.deepEqual(granted, ['o1', 'o2']);

        assert.equal(promoteCanvasMountSlot('o4'), true);
        await o4;
        assert.deepEqual(granted, ['o1', 'o2', 'o4']);

        // Fill the 4th slot so all 4 slots are now busy.
        const vFill = await acquireCanvasMountSlot('visible');
        releases.push(vFill);

        // Queue v1, v2 (visible) and o5 (offscreen), then promote o5 to the very front.
        const v1 = acquireCanvasMountSlot('visible', 'v1').then((r) => { granted.push('v1'); releases.push(r); });
        const v2 = acquireCanvasMountSlot('visible', 'v2').then((r) => { granted.push('v2'); releases.push(r); });
        const o5 = acquireCanvasMountSlot('offscreen', 'o5').then((r) => { granted.push('o5'); releases.push(r); });

        assert.equal(promoteCanvasMountSlot('o5'), true);
        // Promoting a non-existent or already-granted token returns false.
        assert.equal(promoteCanvasMountSlot('o1'), false);

        // Release one slot -> promoted o5 must win ahead of v1, v2, and o3.
        releases.shift()!();
        await o5;
        assert.deepEqual(granted, ['o1', 'o2', 'o4', 'o5']);

        // Drain the rest and verify v1, v2 run before o3.
        while (releases.length > 0) releases.shift()!();
        await Promise.all([v1, v2, o3]);
        assert.deepEqual(granted, ['o1', 'o2', 'o4', 'o5', 'v1', 'v2', 'o3']);
    } finally {
        while (releases.length > 0) releases.pop()!();
    }
});

test('setCanvasMountPriority demotes queued visible waiters and release is idempotent', async () => {
    const releases: Release[] = [];
    const granted: string[] = [];

    try {
        for (let i = 0; i < MAX_CONCURRENT_CANVAS_BOOTS; i++) {
            releases.push(await acquireCanvasMountSlot());
        }

        const tokenA = {};
        const tokenB = {};
        const a = acquireCanvasMountSlot('visible', tokenA).then((r) => { granted.push('a'); releases.push(r); });
        const b = acquireCanvasMountSlot('visible', tokenB).then((r) => { granted.push('b'); releases.push(r); });

        // Demote `a` to offscreen so `b` runs first.
        assert.equal(setCanvasMountPriority(tokenA, 'offscreen'), true);

        const firstRelease = releases.shift()!;
        // Calling release twice must only free one slot (idempotent).
        firstRelease();
        firstRelease();
        await b;
        await flushMicrotasks();
        assert.deepEqual(granted, ['b']);

        // Release remaining slots -> `a` runs as offscreen once no visible waiters remain.
        while (releases.length > 0) releases.shift()!();
        await a;
        assert.deepEqual(granted, ['b', 'a']);
    } finally {
        while (releases.length > 0) releases.pop()!();
    }
});
