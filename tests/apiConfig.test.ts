import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getApiBase, getWsUrl, resolveApiBase, resolveWsUrl } from '../client/src/utils/apiConfig.ts';

const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

describe('client/utils/apiConfig', () => {
  it('falls back to localhost:3001 when window is undefined', () => {
    delete (globalThis as { window?: unknown }).window;
    assert.equal(getApiBase(), 'http://localhost:3001');
    assert.equal(getWsUrl(), 'ws://localhost:3001/ws');
  });

  it('uses same-origin URLs behind Nginx (80/443) and Vite dev proxy (3000)', () => {
    (globalThis as { window?: unknown }).window = {
      location: { protocol: 'https:', host: 'blokus.example.com', hostname: 'blokus.example.com', port: '' },
    };
    assert.equal(getApiBase(), '');
    assert.equal(getWsUrl(), 'wss://blokus.example.com/ws');

    (globalThis as { window?: unknown }).window = {
      location: { protocol: 'http:', host: 'localhost:3000', hostname: 'localhost', port: '3000' },
    };
    assert.equal(getApiBase(), '');
    assert.equal(getWsUrl(), 'ws://localhost:3000/ws');
  });

  it('falls back to port 3001 on unproxied static ports', () => {
    (globalThis as { window?: unknown }).window = {
      location: { protocol: 'http:', host: '192.168.1.20:4173', hostname: '192.168.1.20', port: '4173' },
    };
    assert.equal(getApiBase(), 'http://192.168.1.20:3001');
    assert.equal(getWsUrl(), 'ws://192.168.1.20:3001/ws');
  });

  it('honors explicit VITE_API_BASE overrides with trailing slashes and protocol upgrades', () => {
    const loc = { protocol: 'http:', host: 'localhost:3000', hostname: 'localhost', port: '3000' };
    assert.equal(resolveApiBase(' https://api.blokus.test/// ', loc), 'https://api.blokus.test');
    assert.equal(resolveWsUrl('https://api.blokus.test/', loc), 'wss://api.blokus.test/ws');
    assert.equal(resolveWsUrl('http://10.0.0.5:3001/', loc), 'ws://10.0.0.5:3001/ws');
    assert.equal(resolveWsUrl('wss://ws.blokus.test///', loc), 'wss://ws.blokus.test/ws');
  });
});
