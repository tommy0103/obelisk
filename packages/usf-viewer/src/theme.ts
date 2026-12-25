// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { useCallback, useEffect, useState } from 'react';

export type Theme = 'light' | 'dark';

const STORAGE_KEY = 'obelisk.viewer.theme';
const darkQuery = () => window.matchMedia('(prefers-color-scheme: dark)');

function storedTheme(): Theme | null {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    // Storage is unavailable in some sandboxed frames; fall back to the OS.
    return null;
  }
}

/**
 * Follows the OS scheme until the reader picks one; the pick is remembered.
 * The palette itself is CSS `light-dark()`, so the first paint is already
 * right even before this runs.
 */
export function useTheme(): [Theme, () => void] {
  const [pinned, setPinned] = useState<Theme | null>(storedTheme);
  const [system, setSystem] = useState<Theme>(() => (darkQuery().matches ? 'dark' : 'light'));

  useEffect(() => {
    const query = darkQuery();
    const onChange = () => setSystem(query.matches ? 'dark' : 'light');
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (pinned) root.dataset.theme = pinned;
    else delete root.dataset.theme;
  }, [pinned]);

  const theme = pinned ?? system;
  const toggle = useCallback(() => {
    const next: Theme = theme === 'dark' ? 'light' : 'dark';
    setPinned(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Not persisted; the choice still applies for this page.
    }
  }, [theme]);

  return [theme, toggle];
}
