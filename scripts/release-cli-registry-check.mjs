// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

const [name, version] = process.argv.slice(2);
if (name !== '@obelisk-apps/cli' || !/^\d+\.\d+\.\d+$/.test(version || '')) throw new Error('Invalid release package or version');
const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(15000) });
if (!response.ok) throw new Error(`Registry package lookup failed: HTTP ${response.status}`);
const metadata = await response.json();
if (metadata.name !== name || !metadata.versions || typeof metadata.versions !== 'object') throw new Error('Invalid registry metadata');
if (Object.hasOwn(metadata.versions, version)) throw new Error(`${name}@${version} already exists`);
console.log(`${name}@${version} is absent from npm registry`);
