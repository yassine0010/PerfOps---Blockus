/**
 * Unified network endpoint configuration for Blokus Online.
 * Uses same-origin by default behind Nginx (80/443/default) and Vite dev proxy (3000),
 * supports explicit VITE_API_BASE overrides, and falls back to :3001 on unproxied static ports.
 */

const SAME_ORIGIN_PORTS = new Set(['', '80', '443', '3000']);

export interface WindowLocationLike {
  protocol: string;
  host: string;
  hostname: string;
  port: string;
}

function normalizeConfiguredBase(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  return trimmed ? trimmed.replace(/\/+$/, '') : null;
}

function getConfiguredBase(): string | null {
  const raw =
    typeof import.meta !== 'undefined'
      ? (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_API_BASE
      : undefined;
  return normalizeConfiguredBase(raw);
}

export function resolveApiBase(
  configuredBase: string | null | undefined,
  location?: WindowLocationLike
): string {
  const configured = normalizeConfiguredBase(configuredBase);
  if (configured) {
    return configured;
  }
  if (!location) {
    return 'http://localhost:3001';
  }
  if (SAME_ORIGIN_PORTS.has(location.port)) {
    return '';
  }
  return `${location.protocol}//${location.hostname}:3001`;
}

export function resolveWsUrl(
  configuredBase: string | null | undefined,
  location?: WindowLocationLike
): string {
  const configured = normalizeConfiguredBase(configuredBase);
  if (configured) {
    if (/^https?:\/\//i.test(configured)) {
      return `${configured.replace(/^http/i, 'ws')}/ws`;
    }
    if (/^wss?:\/\//i.test(configured)) {
      return `${configured}/ws`;
    }
  }
  if (!location) {
    return 'ws://localhost:3001/ws';
  }
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (SAME_ORIGIN_PORTS.has(location.port)) {
    return `${wsProto}//${location.host}/ws`;
  }
  return `${wsProto}//${location.hostname}:3001/ws`;
}

export function getApiBase(): string {
  return resolveApiBase(
    getConfiguredBase(),
    typeof window !== 'undefined' ? window.location : undefined
  );
}

export function getWsUrl(): string {
  return resolveWsUrl(
    getConfiguredBase(),
    typeof window !== 'undefined' ? window.location : undefined
  );
}
