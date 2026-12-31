// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// A module namespace without `default`, to spread into mock.module's
// namedExports. Node 26 reads a `default` entry as the default export and assigns
// the other names onto it, which is the real module object: spreading node:fs
// then throws "Cannot redefine property: constants", and on Windows, where
// node:path's default is path.win32, a mocked function overwrites the original.
export function namedExportsOf(namespace) {
  return Object.fromEntries(Object.entries(namespace).filter(([name]) => name !== 'default'));
}
