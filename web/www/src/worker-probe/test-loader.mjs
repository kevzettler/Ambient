import { readFile } from 'node:fs/promises';
import ts from 'typescript';
const cache = new Map();
export async function moduleURL(file) {
    const key = file.href;
    if (cache.has(key)) return cache.get(key);
    let compiled = ts.transpileModule(await readFile(file, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext },
    }).outputText;
    for (const match of [...compiled.matchAll(/(?:from\s+|import\s*)["'](\.\.?\/[^"']+)["']/g)]) {
        const relative = match[1];
        const resolved = await moduleURL(new URL(`${relative}.ts`, file));
        compiled = compiled.replaceAll(`"${relative}"`, JSON.stringify(resolved)).replaceAll(`'${relative}'`, JSON.stringify(resolved));
    }
    const url = `data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`;
    cache.set(key, url); return url;
}
