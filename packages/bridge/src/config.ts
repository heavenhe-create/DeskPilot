import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export interface DeskPilotConfig {
  token: string;
  hostName: string;
  port: number;
  defaultCwd: string;
  createdAt: string;
}

export interface NetworkTarget {
  ip: string;
  mode: 'lan' | 'tailscale' | 'custom' | 'localhost';
  allLanIps: string[];
  tailscaleIp?: string;
}

export function getConfigDir(): string {
  return path.join(os.homedir(), '.deskpilot');
}

export function getConfigPath(): string {
  return path.join(getConfigDir(), 'config.json');
}

export function generateToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

export function loadOrCreateConfig(overrides?: {
  token?: string;
  resetToken?: boolean;
  port?: number;
  hostName?: string;
  defaultCwd?: string;
}): DeskPilotConfig {
  const dir = getConfigDir();
  const cfgPath = getConfigPath();
  let existing: Partial<DeskPilotConfig> = {};

  if (fs.existsSync(cfgPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Partial<DeskPilotConfig>;
    } catch {
      existing = {};
    }
  }

  const token = overrides?.token
    ? overrides.token
    : overrides?.resetToken || !existing.token
      ? generateToken()
      : existing.token;

  const config: DeskPilotConfig = {
    token,
    hostName: overrides?.hostName || existing.hostName || os.hostname(),
    port: overrides?.port ?? existing.port ?? 3890,
    defaultCwd: overrides?.defaultCwd || process.cwd(),
    createdAt: existing.createdAt || new Date().toISOString(),
  };

  // Persist only when using auto-generated/saved config (don't overwrite saved token if temporary CLI override wasn't requested)
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });

  return config;
}

export function detectTailscaleIp(): string | undefined {
  try {
    const out = execFileSync('tailscale', ['ip', '-4'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2500,
      windowsHide: true,
    });
    const ip = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^\d+\.\d+\.\d+\.\d+$/.test(line));
    return ip;
  } catch {
    return undefined;
  }
}

export function listLanIpv4Addresses(): string[] {
  const interfaces = os.networkInterfaces();
  const preferred: string[] = [];
  const fallback: string[] = [];

  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    const lowerName = name.toLowerCase();
    const isVirtual =
      lowerName.includes('vethernet') ||
      lowerName.includes('docker') ||
      lowerName.includes('wsl') ||
      lowerName.includes('vmware') ||
      lowerName.includes('virtualbox') ||
      lowerName.includes('loopback');

    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue; // link-local APIPA
      if (isVirtual || addr.address.startsWith('100.')) {
        fallback.push(addr.address);
      } else {
        preferred.push(addr.address);
      }
    }
  }

  return [...preferred, ...fallback];
}

export function resolveNetworkTarget(options?: {
  host?: string;
  tailscale?: boolean;
}): NetworkTarget {
  const allLanIps = listLanIpv4Addresses();
  const tailscaleIp = detectTailscaleIp();

  if (options?.host && options.host !== '0.0.0.0') {
    return {
      ip: options.host,
      mode: 'custom',
      allLanIps,
      tailscaleIp,
    };
  }

  if (options?.tailscale) {
    if (tailscaleIp) {
      return {
        ip: tailscaleIp,
        mode: 'tailscale',
        allLanIps,
        tailscaleIp,
      };
    }
  }

  if (allLanIps.length > 0) {
    return {
      ip: allLanIps[0],
      mode: 'lan',
      allLanIps,
      tailscaleIp,
    };
  }

  return {
    ip: '127.0.0.1',
    mode: 'localhost',
    allLanIps,
    tailscaleIp,
  };
}
