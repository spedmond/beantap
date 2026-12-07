import { readFile, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

for (const name of ['app', 'demo-data', 'icons', 'map']) {
  const source = await readFile(new URL(`./${name}.ts`, import.meta.url), 'utf8');
  const script = stripTypeScriptTypes(source, { mode: 'transform' });
  await writeFile(new URL(`./${name}.js`, import.meta.url), script);
}
