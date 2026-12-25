// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Layer 1 (Private / Tailscale / Loopback) network bind boundary enforcement
// and Tailscale virtual interface auto-discovery.

import { isIP } from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';

export type BindNetworkZone =
  | 'loopback'
  | 'tailscale'
  | 'private-lan'
  | 'public-or-wildcard';

export interface BindHostClassification {
  readonly allowedInLayer1: boolean;
  readonly normalizedHost: string;
  readonly zone: BindNetworkZone;
  readonly reason?: string;
}

function stripIpv6BracketsAndZone(raw: string): {
  readonly cleanIp: string;
  readonly zoneId: string | null;
} {
  let trimmed = raw.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  const pct = trimmed.indexOf('%');
  if (pct !== -1) {
    return {
      cleanIp: trimmed.slice(0, pct),
      zoneId: trimmed.slice(pct + 1) || null,
    };
  }
  return { cleanIp: trimmed, zoneId: null };
}

function classifyIpv4(ip: string): BindHostClassification {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return {
      allowedInLayer1: false,
      normalizedHost: ip,
      zone: 'public-or-wildcard',
      reason: `Invalid IPv4 bind address "${ip}"`,
    };
  }
  const [a, b] = [parts[0]!, parts[1]!];
  if (a === 0 && b === 0 && parts[2] === 0 && parts[3] === 0) {
    return {
      allowedInLayer1: false,
      normalizedHost: ip,
      zone: 'public-or-wildcard',
      reason:
        'Refusing to bind 0.0.0.0 in Layer 1 private mode; bind 127.0.0.1, pass --tailscale, or specify a Tailscale (100.64.0.0/10) / RFC1918 private LAN IP',
    };
  }
  if (a === 127) {
    return { allowedInLayer1: true, normalizedHost: ip, zone: 'loopback' };
  }
  // Tailscale CGNAT space: 100.64.0.0/10 (100.64.0.0 – 100.127.255.255)
  if (a === 100 && b >= 64 && b <= 127) {
    return { allowedInLayer1: true, normalizedHost: ip, zone: 'tailscale' };
  }
  // RFC1918 + RFC3927 link-local: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16
  if (
    a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
  ) {
    return { allowedInLayer1: true, normalizedHost: ip, zone: 'private-lan' };
  }
  return {
    allowedInLayer1: false,
    normalizedHost: ip,
    zone: 'public-or-wildcard',
    reason: `Refusing to bind non-private public IPv4 address "${ip}" in Layer 1 private mode; use --tailscale or a loopback/RFC1918 private IP`,
  };
}

function expandIpv6Groups(ip: string): number[] | null {
  let working = ip.toLowerCase();
  // Convert trailing embedded IPv4 (e.g. ::ffff:8.8.8.8) into two 16-bit hex groups.
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4Part = working.slice(lastColon + 1);
    if (isIP(v4Part) !== 4) return null;
    const octets = v4Part.split('.').map(Number);
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const full = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  if (full.length !== 8) return null;
  const nums = full.map((g) => Number.parseInt(g, 16));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

export function classifyBindHost(rawHost: string): BindHostClassification {
  const trimmed = rawHost.trim();
  if (!trimmed) {
    return {
      allowedInLayer1: false,
      normalizedHost: trimmed,
      zone: 'public-or-wildcard',
      reason: 'Bind host must not be empty',
    };
  }
  if (trimmed.toLowerCase() === 'localhost') {
    return { allowedInLayer1: true, normalizedHost: '127.0.0.1', zone: 'loopback' };
  }

  const { cleanIp, zoneId } = stripIpv6BracketsAndZone(trimmed);
  const ipVersion = isIP(cleanIp);

  if (ipVersion === 4) {
    return classifyIpv4(cleanIp);
  }

  if (ipVersion === 6) {
    const groups = expandIpv6Groups(cleanIp);
    const normalized = zoneId ? `${cleanIp}%${zoneId}` : cleanIp;
    if (!groups) {
      return {
        allowedInLayer1: false,
        normalizedHost: normalized,
        zone: 'public-or-wildcard',
        reason: `Invalid IPv6 bind address "${rawHost}"`,
      };
    }

    // Wildcard ::
    if (groups.every((g) => g === 0)) {
      return {
        allowedInLayer1: false,
        normalizedHost: normalized,
        zone: 'public-or-wildcard',
        reason:
          'Refusing to bind :: in Layer 1 private mode; bind 127.0.0.1 / ::1, pass --tailscale, or specify a Tailscale / ULA private IP',
      };
    }

    // Loopback ::1
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) {
      return { allowedInLayer1: true, normalizedHost: normalized, zone: 'loopback' };
    }

    // IPv4-mapped IPv6 ::ffff:a.b.c.d -> classify embedded IPv4!
    if (
      groups.slice(0, 5).every((g) => g === 0)
      && groups[5] === 0xffff
    ) {
      const a = (groups[6]! >> 8) & 0xff;
      const b = groups[6]! & 0xff;
      const c = (groups[7]! >> 8) & 0xff;
      const d = groups[7]! & 0xff;
      const v4Class = classifyIpv4(`${a}.${b}.${c}.${d}`);
      return {
        ...v4Class,
        normalizedHost: normalized,
      };
    }

    // Tailscale IPv6 ULA prefix: fd7a:115c:a1e0::/48
    if (groups[0] === 0xfd7a && groups[1] === 0x115c && groups[2] === 0xa1e0) {
      return { allowedInLayer1: true, normalizedHost: normalized, zone: 'tailscale' };
    }

    // RFC4193 IPv6 ULA (fc00::/7) and RFC4291 Link-Local (fe80::/10)
    if ((groups[0]! & 0xfe00) === 0xfc00 || (groups[0]! & 0xffc0) === 0xfe80) {
      return { allowedInLayer1: true, normalizedHost: normalized, zone: 'private-lan' };
    }

    return {
      allowedInLayer1: false,
      normalizedHost: normalized,
      zone: 'public-or-wildcard',
      reason: `Refusing to bind non-private public IPv6 address "${normalized}" in Layer 1 private mode`,
    };
  }

  return {
    allowedInLayer1: false,
    normalizedHost: trimmed,
    zone: 'public-or-wildcard',
    reason: `Refusing to bind non-IP host "${trimmed}" in Layer 1 private mode; pass an explicit loopback, Tailscale, or private LAN IP address, or pass --tailscale`,
  };
}

export function assertLayer1BindHost(rawHost: string): {
  readonly normalizedHost: string;
  readonly zone: 'loopback' | 'tailscale' | 'private-lan';
} {
  const result = classifyBindHost(rawHost);
  if (!result.allowedInLayer1 || result.zone === 'public-or-wildcard') {
    throw new Error(
      result.reason
        ?? `Refusing to bind "${rawHost}" in Layer 1 private mode`,
    );
  }
  return {
    normalizedHost: result.normalizedHost,
    zone: result.zone,
  };
}

export function discoverTailscaleHost(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string {
  const entries = Object.entries(interfaces).filter(
    (entry): entry is [string, NetworkInterfaceInfo[]] => Array.isArray(entry[1]),
  );
  // Prefer explicit tailscale / utun / ts interfaces first.
  entries.sort(([nameA], [nameB]) => {
    const score = (n: string) => (/^(?:tailscale|utun|ts\d)/i.test(n) ? 0 : 1);
    return score(nameA) - score(nameB);
  });

  let fallbackV6: string | null = null;
  for (const [, addrs] of entries) {
    for (const info of addrs) {
      if (info.internal) continue;
      const classification = classifyBindHost(info.address);
      if (classification.zone !== 'tailscale') continue;
      if (info.family === 'IPv4') {
        return classification.normalizedHost;
      }
      if (fallbackV6 === null) {
        fallbackV6 = classification.normalizedHost;
      }
    }
  }
  if (fallbackV6 !== null) return fallbackV6;
  throw new Error(
    'No active Tailscale interface (100.64.0.0/10 or fd7a:115c:a1e0::/48) detected; ensure Tailscale is connected or pass --host <private-ip>',
  );
}

export function formatHttpOriginHost(host: string): string {
  const { cleanIp, zoneId } = stripIpv6BracketsAndZone(host);
  if (isIP(cleanIp) === 6) {
    return `[${zoneId ? `${cleanIp}%25${zoneId}` : cleanIp}]`;
  }
  return cleanIp;
}
