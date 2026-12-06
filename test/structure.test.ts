// ABOUTME: Structural guards that types alone can't enforce: only access.ts may construct a Permit, and only
// imsg.ts may spawn the imsg child or name rpc methods on the wire.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(import.meta.dir, '..', 'src');

function sources(dir: string): Array<string> {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  );
}

test('a Permit is constructed only in src/access.ts', () => {
  const offenders = sources(SRC)
    .filter((f) => relative(SRC, f) !== 'access.ts')
    .filter((f) => /as\s+Permit\b|<Permit>|satisfies\s+Permit\b/.test(readFileSync(f, 'utf8')))
    .map((f) => relative(SRC, f));
  expect(offenders).toEqual([]);
});

test("only src/imsg.ts writes to imsg's stdin", () => {
  const offenders = sources(SRC)
    .filter((f) => relative(SRC, f) !== 'imsg.ts')
    .filter((f) => /jsonrpc|['"]rpc['"]/.test(readFileSync(f, 'utf8')))
    .map((f) => relative(SRC, f));
  expect(offenders).toEqual([]);
});
