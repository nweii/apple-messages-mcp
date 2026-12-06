// ABOUTME: Test preload: marks the process as a test run and points the OAuth token store at a disposable temp
// directory before any test imports the app, so tests never write next to the repo or a real store.
import { afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'apple-messages-mcp-test-'));
process.env.MESSAGES_TEST = '1';
process.env.TOKEN_STORE_PATH = join(dir, 'tokens.json');
process.env.LOG_DIR = join(dir, 'logs');
export const TEST_DIR = dir;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
