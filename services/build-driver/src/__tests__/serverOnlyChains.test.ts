import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serverOnlyChains } from '../adapters/webpack';

test('names every file in the entry that leads to server-only code', () => {
  const m = (resource: string) => ({ resource });
  const entry = m('/scratch/statecraft-entry-source.tsx');
  const navbar = m('/repo/components/navbar.tsx');
  const menu = m('/repo/components/menu.tsx');
  const footer = m('/repo/components/footer.tsx');
  const button = m('/repo/components/button.tsx');
  const shop = m('/repo/lib/shop.ts');
  const incoming = new Map<any, any[]>([
    [shop, [menu, footer]],
    [menu, [navbar]],
    [navbar, [entry]],
    [footer, [entry]],
    [button, [entry]],
  ]);
  const stats = {
    compilation: {
      moduleGraph: { getIncomingConnections: (x: any) => (incoming.get(x) ?? []).map((originModule) => ({ originModule })) },
      errors: [
        { module: shop, message: 'This API is only available in Server Components but one of its parents is marked with "use client"' },
        { module: button, message: 'Some other error' },
      ],
    },
  };
  assert.deepEqual(serverOnlyChains(stats, '/scratch', '/repo'), [
    { imported: 'components/footer.tsx', reaches: 'lib/shop.ts' },
    { imported: 'components/navbar.tsx', reaches: 'lib/shop.ts' },
  ]);
});
