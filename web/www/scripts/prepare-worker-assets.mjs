// Optional local fixture preparation. The normal web build does not depend on game assets.
import { cp, mkdir, readdir, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const buildRoot = fileURLToPath(new URL('../../../../wingrivals/build/', import.meta.url));
const candidates = [];
for (const entry of await readdir(buildRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const source = path.join(buildRoot, entry.name, 'assets/ships/fighter01.glb');
    try { candidates.push({ source, modified: (await stat(path.join(source, 'models/main.json'))).mtimeMs }); } catch { /* not this package */ }
}
candidates.sort((a, b) => b.modified - a.modified);
if (!candidates.length) throw new Error('Build Wingrivals assets first; fighter01.glb/models/main.json was not found.');
const destination = fileURLToPath(new URL('../public/worker-assets/fighter01.glb/', import.meta.url));
await mkdir(destination, { recursive: true });
for (const entry of await readdir(candidates[0].source, { withFileTypes: true })) {
    if (entry.isDirectory() && ['models', 'meshes', 'materials', 'images', 'animations', 'skins'].includes(entry.name)) {
        await cp(path.join(candidates[0].source, entry.name), path.join(destination, entry.name), { recursive: true });
    }
}
console.log(`Prepared fighter fixture from ${candidates[0].source}`);
