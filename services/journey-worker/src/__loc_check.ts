import { LocalFsSource } from './fileSource.js';
import { locateComponentSource } from './componentImport/locate.js';
const src = new LocalFsSource(process.argv[2]);
for (const n of ['Button', 'Chip', 'Drawer', 'Missing']) {
  const r = await locateComponentSource(src, n);
  console.log(`${n.padEnd(9)} ${r ? `${r.via.padEnd(11)} ${r.path}` : 'NOT FOUND'}`);
}
