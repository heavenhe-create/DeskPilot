import { describe, expect, it } from 'vitest';
import { extractTunnelUrl } from '../tunnel.js';
import {
  isValidTunnelHostname,
  normalizeTunnelHostname,
  parseSetupTunnelArgs,
  suggestTunnelName,
} from '../tunnelSetup.js';

describe('extractTunnelUrl', () => {
  it('extracts Cloudflare trycloudflare.com HTTPS URL', () => {
    const sample = `
2026-12-03T04:15:00Z INF +--------------------------------------------------------------------------------------------+
2026-12-03T04:15:00Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |
2026-12-03T04:15:00Z INF |  https://gentle-breeze-4219.trycloudflare.com                                            |
2026-12-03T04:15:00Z INF +--------------------------------------------------------------------------------------------+
`;
    expect(extractTunnelUrl('cloudflare', sample)).toBe(
      'https://gentle-breeze-4219.trycloudflare.com',
    );
  });

  it('extracts real Pinggy tunnel URL while ignoring dashboard.pinggy.io', () => {
    const sample = `
You are not authenticated.
Your tunnel will expire in 60 minutes. Upgrade to Pinggy Pro to get unrestricted tunnels. https://dashboard.pinggy.io
https://qpqia-104-247-212-9.free.pinggy.net
https://wwgmm-104-247-212-9.run.pinggy-free.link
`;
    expect(extractTunnelUrl('pinggy', sample)).toBe(
      'https://qpqia-104-247-212-9.free.pinggy.net',
    );
  });

  it('extracts ngrok HTTPS URL', () => {
    const sample = `t=2026-12-03 lvl=info msg="started tunnel" obj=tunnels name=command_line addr=http://localhost:3890 url=https://abc123.ngrok-free.app`;
    expect(extractTunnelUrl('ngrok', sample)).toBe('https://abc123.ngrok-free.app');
  });
});

describe('setup-tunnel helpers', () => {
  it('normalizes and validates custom hostnames', () => {
    expect(normalizeTunnelHostname('  HTTPS://Home.Example.Dev/path/  ')).toBe('home.example.dev');
    expect(isValidTunnelHostname('home.example.dev')).toBe(true);
    expect(isValidTunnelHostname('pilot.sub.example.com')).toBe(true);
    expect(isValidTunnelHostname('localhost')).toBe(false);
    expect(isValidTunnelHostname('192.168.1.10')).toBe(false);
    expect(isValidTunnelHostname('bad host.com')).toBe(false);
  });

  it('suggests per-host tunnel names and parses CLI flags', () => {
    expect(suggestTunnelName('home.example.dev')).toBe('deskpilot-home');
    expect(suggestTunnelName('work-mac.example.dev')).toBe('deskpilot-work-mac');
    expect(parseSetupTunnelArgs(['home.example.dev', '--name', 'dp-home'])).toEqual({
      hostname: 'home.example.dev',
      name: 'dp-home',
      show: false,
      clear: false,
      help: false,
    });
    expect(parseSetupTunnelArgs(['--show'])).toEqual({
      hostname: undefined,
      name: undefined,
      show: true,
      clear: false,
      help: false,
    });
  });
});
