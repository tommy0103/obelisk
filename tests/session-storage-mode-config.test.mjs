// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  isValidSessionStorageMode,
  readPersistedProviderSettings,
  resolveSessionStorageMode,
  writePersistedSessionStorageMode,
} from '../packages/core/src/provider-settings.ts';
import {
  assertValidPersistedSetting,
  setPersistedSetting,
} from '../app/src/main/provider-settings.ts';
import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

test('provider-settings: validates, defaults, and atomically updates sessionStorageMode while preserving unrelated keys', () => {
  const dir = makeTempDir('obelisk-storage-mode-unit-');
  const settingsPath = join(dir, 'nested', 'settings.json');

  assert.equal(isValidSessionStorageMode('external'), true);
  assert.equal(isValidSessionStorageMode('self-contained'), true);
  assert.equal(isValidSessionStorageMode('hybrid'), false);
  assert.equal(isValidSessionStorageMode(null), false);
  assert.equal(isValidSessionStorageMode(undefined), false);

  // Missing file defaults to 'external'
  const missing = readPersistedProviderSettings(settingsPath);
  assert.equal(missing.ok, true);
  assert.equal(resolveSessionStorageMode(missing.settings), 'external');

  // Creates parent directories and writes 'self-contained'
  writePersistedSessionStorageMode('self-contained', settingsPath);
  const afterFirstWrite = readPersistedProviderSettings(settingsPath);
  assert.equal(afterFirstWrite.ok, true);
  assert.equal(resolveSessionStorageMode(afterFirstWrite.settings), 'self-contained');

  // Preserves providerRoots, retiredProviders, copilotEditions, and custom keys
  writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        providerRoots: { claude: '/custom/claude' },
        retiredProviders: ['dsbot'],
        copilotEditions: { insiders: false },
        customFlag: 42,
        sessionStorageMode: 'self-contained',
      },
      null,
      2,
    ),
  );
  writePersistedSessionStorageMode('external', settingsPath);
  const preserved = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(preserved, {
    providerRoots: { claude: '/custom/claude' },
    retiredProviders: ['dsbot'],
    copilotEditions: { insiders: false },
    customFlag: 42,
    sessionStorageMode: 'external',
  });

  // Invalid mode rejected on read (fail-closed)
  writeFileSync(settingsPath, JSON.stringify({ sessionStorageMode: 'hybrid' }));
  const badRead = readPersistedProviderSettings(settingsPath);
  assert.equal(badRead.ok, false);
  assert.match(badRead.error ?? '', /sessionStorageMode/);

  // Malformed JSON refuses write so corrupted user edits are never silently clobbered
  writeFileSync(settingsPath, '{ invalid json');
  assert.throws(
    () => writePersistedSessionStorageMode('self-contained', settingsPath),
    /Unable to read Obelisk settings/,
  );
  assert.equal(readFileSync(settingsPath, 'utf8'), '{ invalid json');
});

test('desktop provider-settings: validates and mutates sessionStorageMode triggering reindex check', () => {
  assert.doesNotThrow(() => assertValidPersistedSetting('sessionStorageMode', 'external'));
  assert.doesNotThrow(() => assertValidPersistedSetting('sessionStorageMode', 'self-contained'));
  assert.doesNotThrow(() => assertValidPersistedSetting('sessionStorageMode', null));
  assert.throws(
    () => assertValidPersistedSetting('sessionStorageMode', 'invalid'),
    /sessionStorageMode/,
  );

  const persisted = { providerRoots: { pi: '/tmp/pi' } };
  assert.equal(setPersistedSetting(persisted, 'sessionStorageMode', 'self-contained'), true);
  assert.equal(persisted.sessionStorageMode, 'self-contained');
  assert.equal(setPersistedSetting(persisted, 'sessionStorageMode', null), true);
  assert.equal('sessionStorageMode' in persisted, false);
});

test('CLI: obelisk config session-storage-mode reads, updates, honors OBELISK_HOME, and exposes --help', () => {
  const home = makeTempDir('obelisk-config-cli-');

  // Help flags exit 0 on stdout without writing settings.json
  for (const args of [
    ['config', '--help'],
    ['config', '-h'],
    ['config', 'session-storage-mode', '--help'],
    ['--help'],
  ]) {
    const res = runCli(args, { home });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '');
    assert.match(res.stdout, /session-storage-mode|config/);
  }

  // Default read prints external
  const getInitial = runCli(['config', 'session-storage-mode'], { home });
  assert.equal(getInitial.status, 0, getInitial.stderr);
  assert.equal(getInitial.stdout, 'external\n');
  assert.equal(getInitial.stderr, '');

  // Pre-seed unrelated settings to verify CLI write preserves them
  const obeliskDir = join(home, '.obelisk');
  mkdirSync(obeliskDir, { recursive: true });
  const settingsPath = join(obeliskDir, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({ retiredProviders: ['kimi'] }, null, 2));

  const setSelf = runCli(['config', 'session-storage-mode', 'self-contained'], { home });
  assert.equal(setSelf.status, 0, setSelf.stderr);
  assert.equal(setSelf.stdout, 'self-contained\n');
  assert.equal(setSelf.stderr, '');

  const getAfterSet = runCli(['config', 'session-storage-mode'], { home });
  assert.equal(getAfterSet.status, 0, getAfterSet.stderr);
  assert.equal(getAfterSet.stdout, 'self-contained\n');
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, 'utf8')), {
    retiredProviders: ['kimi'],
    sessionStorageMode: 'self-contained',
  });

  // OBELISK_HOME override takes precedence over HOME/.obelisk
  const customObeliskHome = join(home, 'custom-obelisk-home');
  const setCustom = runCli(['config', 'session-storage-mode', 'external'], {
    home,
    env: { OBELISK_HOME: customObeliskHome },
  });
  assert.equal(setCustom.status, 0, setCustom.stderr);
  assert.equal(setCustom.stdout, 'external\n');
  assert.equal(
    JSON.parse(readFileSync(join(customObeliskHome, 'settings.json'), 'utf8')).sessionStorageMode,
    'external',
  );
  // Original HOME/.obelisk/settings.json untouched
  assert.equal(
    JSON.parse(readFileSync(settingsPath, 'utf8')).sessionStorageMode,
    'self-contained',
  );

  // Invalid mode, unknown key, extra args, and corrupted settings.json fail closed on stderr
  const badMode = runCli(['config', 'session-storage-mode', 'bogus'], { home });
  assert.equal(badMode.status, 1);
  assert.equal(badMode.stdout, '');
  assert.match(badMode.stderr, /external|self-contained/);

  const badKey = runCli(['config', 'unknown-setting'], { home });
  assert.equal(badKey.status, 1);
  assert.equal(badKey.stdout, '');
  assert.match(badKey.stderr, /session-storage-mode/);

  const extraArg = runCli(['config', 'session-storage-mode', 'external', 'extra'], { home });
  assert.equal(extraArg.status, 1);
  assert.equal(extraArg.stdout, '');

  writeFileSync(settingsPath, '{"sessionStorageMode":"corrupt-mode"}');
  const corruptRead = runCli(['config', 'session-storage-mode'], { home });
  assert.equal(corruptRead.status, 1);
  assert.equal(corruptRead.stdout, '');
  assert.match(corruptRead.stderr, /sessionStorageMode/);
});
