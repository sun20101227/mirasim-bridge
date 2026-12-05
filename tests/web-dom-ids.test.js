'use strict';
// Static contract gate for the vanilla ESM web console:
//   1. No duplicate element `id="..."` attributes in web/index.html.
//   2. Every `$('id')` lookup in web/*.js resolves to an id declared in
//      web/index.html or created dynamically via `.id = '...'` in web/*.js.
//   3. Every relative ES module import in web/*.js points to an existing file
//      registered in manifest.json's panel_assets.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const webDir = path.join(root, 'web');

test('web/index.html declares unique element IDs', () => {
  const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
  const counts = new Map();
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  }
  const dupes = [...counts].filter(([, n]) => n > 1).map(([id]) => id).sort();
  assert.deepEqual(dupes, [], 'Duplicate HTML element IDs in web/index.html: ' + dupes.join(', '));
});

test('every $() DOM lookup in web/*.js maps to a real HTML or dynamically created ID', () => {
  const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
  const knownIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const lookups = new Map();

  for (const file of fs.readdirSync(webDir).filter((f) => f.endsWith('.js')).sort()) {
    const src = fs.readFileSync(path.join(webDir, file), 'utf8');
    for (const m of src.matchAll(/\.id\s*=\s*['"]([A-Za-z0-9_-]+)['"]/g)) {
      knownIds.add(m[1]);
    }
    for (const m of src.matchAll(/\$\(\s*['"]([A-Za-z0-9_-]+)['"]\s*\)/g)) {
      if (!lookups.has(m[1])) lookups.set(m[1], new Set());
      lookups.get(m[1]).add(file);
    }
  }

  const missing = [];
  for (const [id, files] of [...lookups.entries()].sort()) {
    if (!knownIds.has(id)) missing.push(`#${id} (referenced in ${[...files].join(', ')})`);
  }
  assert.deepEqual(missing, [], 'Dangling $() DOM ID lookups:\n  ' + missing.join('\n  '));
});

test('every relative ESM import in web/*.js resolves to a file registered in manifest.json', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  const shipped = new Set(Object.values(manifest.panel_assets).map(([file]) => file));
  const problems = [];

  for (const file of fs.readdirSync(webDir).filter((f) => f.endsWith('.js')).sort()) {
    const src = fs.readFileSync(path.join(webDir, file), 'utf8');
    for (const m of src.matchAll(/\b(?:import|export)\b[^;'"]*\bfrom\s*['"]\.\/([^'"]+)['"]/g)) {
      const target = m[1];
      if (!fs.existsSync(path.join(webDir, target))) problems.push(`${file} imports missing ./${target}`);
      else if (!shipped.has(target)) problems.push(`${file} imports ./${target} which is not in manifest.json panel_assets`);
    }
  }
  assert.deepEqual(problems, [], 'Unregistered or broken web ESM imports:\n  ' + problems.join('\n  '));
});
