import { describe, expect, it } from 'vitest';
import { extractTunnelUrl } from '../tunnel.js';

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
