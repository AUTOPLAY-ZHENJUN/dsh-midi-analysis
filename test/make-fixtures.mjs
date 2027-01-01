/**
 * Writes the programmatic test fixtures to test/fixtures/*.mid so the MIDI plugin
 * can be tried by hand, e.g. `midi_analyze({ path: "test/fixtures/c-major.mid" })`.
 *
 *   node test/make-fixtures.mjs
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURES } from './fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, 'fixtures');
await mkdir(outDir, { recursive: true });

for (const [name, make] of FIXTURES) {
  const buf = make();
  if (!Buffer.isBuffer(buf) || buf.length === 0) throw new Error(`fixture ${name} produced no data`);
  await writeFile(path.join(outDir, name), buf);
  console.log(`${name.padEnd(22)} ${String(buf.length).padStart(6)} bytes`);
}
console.log(`\nWrote ${FIXTURES.length} MIDI fixtures to ${outDir}`);
