// ABOUTME: Upgrade checks follow a replaced symlink and suppress duplicate Homebrew events.
import { expect, test } from 'bun:test';
import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareCatalog, monitorUpgrades } from '../src/upgrades.ts';

function status(supportedMethods?: Array<string>) {
  return { version: '0.23.0', databaseReady: false, methods: new Set<string>(), supportedMethods };
}

test('only unreviewed RPC names count, regardless of bridge and sending permissions', () => {
  expect(compareCatalog(status())).toBeUndefined();
  expect(compareCatalog(status(['<bad>']))).toBeUndefined();
  const report = compareCatalog(status(['send', 'icloud.sync', 'chats.delete', 'example.new', 'example.new']));
  expect(report?.unreviewed_methods).toEqual(['example.new']);
});

test('burst, same-target relink, scratch files and a later release with no findings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'upgrade-'));
  const bin = join(dir, 'imsg');
  function replace(name: string) {
    symlinkSync(name, join(dir, 'next'));
    renameSync(join(dir, 'next'), bin);
  }
  for (const name of ['old', 'new', 'newer']) writeFileSync(join(dir, name), '');
  replace('old');
  let calls = 0;
  const logs: Array<string> = [];
  const watcher = monitorUpgrades(bin, async () => {
    calls++;
    if (calls === 1) throw new Error('link not ready');
    return status(calls === 2 ? ['test.new'] : ['status']);
  }, line => logs.push(String(line)));
  try {
    watcher.start(status(['status']));
    replace('new');
    replace('new');
    for (let i = 0; i < 60 && !watcher.notice(); i++) await Bun.sleep(50);
    expect(watcher.notice()?.unreviewed_methods).toEqual(['test.new']);
    replace('new');
    writeFileSync(join(dir, 'unrelated'), '');
    await Bun.sleep(750);
    expect(calls).toBe(2);
    expect(logs).toHaveLength(1);
    replace('newer');
    for (let i = 0; i < 40 && watcher.notice(); i++) await Bun.sleep(50);
    expect(calls).toBe(3);
    expect(watcher.notice()).toBeUndefined();
  } finally {
    watcher.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 8000);
