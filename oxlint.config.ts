// ABOUTME: Oxlint config: Cloudflare's preset plus the vendored anti-slop rules it doesn't cover.
import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
  ...cloudflare,
  ignorePatterns: [...cloudflare.ignorePatterns, 'tools/oxlint/anti-slop/**'],
  jsPlugins: [
    ...cloudflare.jsPlugins,
    { name: 'anti-slop', specifier: './tools/oxlint/anti-slop/index.ts' },
  ],
  rules: {
    ...cloudflare.rules,
    // Single-line guard clauses stay brace-less; multi-line bodies need braces.
    curly: ['error', 'multi-line'],
    // The server logs startup status, sleep recovery, and allowlist problems on stdout/stderr.
    'no-console': 'off',
    // Callers branch on domain Error subclasses (ImsgUnavailable, SendUncertain, ToolFailure, etc.).
    '@nkzw/no-instanceof': 'off',
    'anti-slop/no-module-mocking': 'error',
    'anti-slop/no-shape-in-symbol-names': 'error',
    // Every source cast states its invariant in a SAFETY comment instead of banning assertions.
    'anti-slop/require-safety-comment-for-type-assertion': 'error',
    'typescript/no-unsafe-type-assertion': 'off',
    // defineTool builds generic MCP structuredContent payloads across every tool.
    'quality/no-unsafe-dictionary-type': 'off',
    'quality/no-known-value-widening': 'off',
    'quality/no-unknown-returns': 'off',
    // Conditional spreads omit optional JSON fields rather than emitting undefined.
    'quality/no-conditional-empty-object-spread': 'off',
    // Helpers stay beside the factory that uses them.
    'unicorn/consistent-function-scoping': 'off',
    // Only defineTool's schema-agnostic server.registerTool call, which carries a SAFETY comment.
    'typescript/no-unsafe-call': 'off',
  },
  overrides: [
    ...cloudflare.overrides,
    {
      // Tests construct fixture values with casts and inspect JSON tool results dynamically.
      files: ['test/**'],
      rules: {
        'anti-slop/require-safety-comment-for-type-assertion': 'off',
        'typescript/no-unsafe-return': 'off',
      },
    },
    {
      // bun-types declares `expect(promise).rejects` matchers as returning void, while Bun returns a promise.
      files: ['test/**'],
      rules: { 'typescript/await-thenable': 'off' },
    },
  ],
});
