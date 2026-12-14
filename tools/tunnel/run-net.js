import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import https from 'node:https';
import { DEFAULT_ALLOW_LIST, GAMEDAY_ALLOW_LIST } from './constants.js';

// 1. Parse Mode (npm run net:all passes --all)
const isAllMode = process.argv.includes('--all');
const DEFAULT_TUNNEL_ID = 'a08a9958-0082-4fcd-9a2e-241af1234c1a';

function resolveTunnelHostname(configFile) {
  if (process.env.ESEDRE_TUNNEL_HOST) return process.env.ESEDRE_TUNNEL_HOST;
  if (fs.existsSync(configFile)) {
    try {
      const content = fs.readFileSync(configFile, 'utf-8');
      const match = content.match(/hostname:\s*([^\s\r\n]+)/);
      if (match && match[1]) return match[1];
    } catch {}
  }
  return null;
}

function resolveTunnelId(configFile, fallbackTunnelId) {
  if (fs.existsSync(configFile)) {
    try {
      const content = fs.readFileSync(configFile, 'utf-8');
      const match = content.match(/^tunnel:\s*([^\s\r\n]+)/m);
      if (match && match[1]) return match[1].trim();
    } catch {}
  }
  return fallbackTunnelId;
}

const localConfigFile = path.resolve(import.meta.dirname, 'config.yml');
const tunnelHostname = resolveTunnelHostname(localConfigFile);
console.log(`\n🚀 [Esedre] Starting Vite Dev Server & Cloudflare Tunnel${tunnelHostname ? ` (${tunnelHostname})` : ''}...\n`);

// 2. Locate cloudflared binary
function getCloudflaredPath() {
  const candidates = [
    path.join(os.homedir(), '.cloudflared', 'cloudflared.exe'),
    path.join(os.homedir(), '.cloudflared', 'cloudflared'),
    path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
    'cloudflared',
  ];
  for (const candidate of candidates) {
    if (candidate === 'cloudflared' || fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'cloudflared';
}

// 3. Check if local ISP is actively intercepting Cloudflare Edge with fake certs (matchday block)
function checkIspMatchBlockOnce() {
  return new Promise((resolve) => {
    const req = https.request('https://188.114.96.5', { timeout: 1500 }, () => {
      resolve({ blocked: false, certIntercepted: false });
    });
    req.on('timeout', () => {
      req.destroy(new Error('ETIMEDOUT'));
    });
    req.on('error', (err) => {
      const certIntercepted =
        Boolean(err?.message?.includes('self-signed')) || err?.code === 'DEPTH_ZERO_SELF_SIGNED_CERT';
      const resetOrTimeout = err?.code === 'ECONNRESET' || err?.message === 'ETIMEDOUT';
      resolve({ blocked: certIntercepted || resetOrTimeout, certIntercepted });
    });
    req.end();
  });
}

async function checkIspMatchBlock() {
  const first = await checkIspMatchBlockOnce();
  if (!first.blocked) return false;
  if (first.certIntercepted) return true;
  // Require 2/2 consecutive failures for non-cert resets/timeouts to avoid transient false positives
  const second = await checkIspMatchBlockOnce();
  return second.blocked;
}

function isPortInUse(port) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(400);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => {
      resolve(false);
    });
    socket.connect(port, '127.0.0.1');
  });
}

// 4. Fetch external public IP addresses (IPv4 and IPv6)
async function getDetectedIps() {
  const ips = new Set();

  try {
    const res = await fetch('https://1.1.1.1/cdn-cgi/trace', { signal: AbortSignal.timeout(5674) });
    if (res.ok) {
      const text = await res.text();
      const match = text.match(/^ip=(.+)$/m);
      if (match && match[1]) ips.add(match[1].trim());
    }
  } catch {}

  try {
    const res = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(5674) });
    if (res.ok) {
      const data = await res.json();
      if (data.ip) ips.add(data.ip.trim());
    }
  } catch {}

  try {
    const res = await fetch('https://api64.ipify.org?format=json', { signal: AbortSignal.timeout(5674) });
    if (res.ok) {
      const data = await res.json();
      if (data.ip) ips.add(data.ip.trim());
    }
  } catch {}

  return Array.from(ips);
}

async function main() {
  const cloudflaredPath = getCloudflaredPath();
  const viteCliPath = path.resolve('node_modules/vite/bin/vite.js');

  let allowedIpsEnv = '';

  if (isAllMode) {
    console.log('🔓 [Security] PUBLIC MODE ACTIVE: Tunnel is open to ALL external IP addresses.\n');
    allowedIpsEnv = '*';
  } else {
    console.log('🔍 [Security] Resolving current external IP addresses for whitelist...');
    const isMatchBlockActive = await checkIspMatchBlock();
    const detectedIps = await getDetectedIps();

    let extraIps = [];
    if (process.env.EXTRA_ALLOWED_IPS) {
      extraIps = process.env.EXTRA_ALLOWED_IPS.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (isMatchBlockActive) {
      console.log('⚽ \x1b[33m[ISP Match-Day Block Detected]\x1b[0m Spanish ISP is actively dropping direct Cloudflare Edge packets.');
      console.log('   🛡️  \x1b[32m[Auto-Profile: GAMEDAY_ALLOW_LIST]\x1b[0m Enabled Cloudflare WARP mobile subnet (2a09:bac0::/28).\n');
      extraIps = [...DEFAULT_ALLOW_LIST, ...GAMEDAY_ALLOW_LIST];
    } else {
      console.log('🏠 \x1b[32m[Auto-Profile: DEFAULT_ALLOW_LIST]\x1b[0m No ISP match block detected. Enforcing strict Home IP whitelist.\n');
      extraIps = [...DEFAULT_ALLOW_LIST];
    }

    extraIps.forEach((ip) => {
      if (ip && !detectedIps.includes(ip)) detectedIps.push(ip);
    });

    if (detectedIps.length > 0) {
      allowedIpsEnv = detectedIps.join(',');
      console.log('🔒 [Security] IP WHITELIST ACTIVE:');
      console.log(`   - Allowed IP(s)/Ranges: ${detectedIps.join(', ')}`);
      console.log('   - Direct Connections: Localhost (127.0.0.1)');
      console.log('   - External requests from other IPs will be hard-dropped.');
      console.log('   (Tip: Run "npm run net:all" to allow all external IPs)\n');
    } else {
      console.warn('⚠️  [Security] Could not resolve external IP addresses. Failing closed to loopback only.\n');
      allowedIpsEnv = '127.0.0.1,::1';
    }
  }

  // 4. Start Vite bound strictly to localhost (cloudflared connects locally)
  const vite = spawn(process.execPath, [viteCliPath, '--port=5674', '--host=127.0.0.1'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      TUNNEL_ALLOWED_IPS: allowedIpsEnv,
    },
  });
  vite.on('error', (err) => {
    console.error('❌ [Esedre] Failed to start Vite:', err.message);
  });

  // 5. Start Tunnel with HTTP/2 transport protocol (avoids UDP QUIC hairpin/NAT drops on LAN)
  const tokenFile = path.resolve(import.meta.dirname, 'token.txt');
  const token =
    process.env.CLOUDFLARE_TUNNEL_TOKEN ||
    (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf-8').trim() : null);

  const configFile = path.resolve(import.meta.dirname, 'config.yml');
  if (!token && !fs.existsSync(configFile)) {
    console.warn('\n⚠️  [Cloudflare Tunnel] Neither tools/tunnel/config.yml nor token.txt was found.');
    console.warn('   Copy tools/tunnel/config.yml.example to tools/tunnel/config.yml and configure your tunnel.\n');
  }

  const tunnelId = resolveTunnelId(configFile, DEFAULT_TUNNEL_ID);
  const credFile = path.join(os.homedir(), '.cloudflared', `${tunnelId}.json`);
  const tunnelArgs = token
    ? ['tunnel', 'run', '--protocol', 'http2', '--token', token]
    : [
        '--config',
        configFile,
        'tunnel',
        'run',
        ...(fs.existsSync(credFile) ? ['--cred-file', credFile] : []),
        '--protocol',
        'http2',
        tunnelId,
      ];

  // Skip cloudflared 2026.10+ startup UDP QUIC pre-checks by default (we pin --protocol http2; set TUNNEL_NO_PRECHECKS=false to diagnose travel networks)
  const tunnel = spawn(cloudflaredPath, tunnelArgs, {
    stdio: 'inherit',
    shell: false,
    env: {
      ...process.env,
      TUNNEL_NO_PRECHECKS: process.env.TUNNEL_NO_PRECHECKS ?? 'true',
    },
  });
  tunnel.on('error', (err) => {
    console.error(`⚠️ [Esedre] Failed to start cloudflared (${err.message}). Vite dev server remains active locally.`);
  });

  // 6. Conditionally Start Esedre Server Daemon (port 5674 gateway, 5675 UI, 5676 API)
  const isEsedreDisabled =
    process.argv.includes('--no-esedre') ||
    process.env.NO_ESEDRE === 'true';

  const esedrePathCandidates = [
    path.resolve(import.meta.dirname, '../../dist/esedre.mjs'),
  ];
  const esedreConfigCandidates = [
    path.resolve(import.meta.dirname, '../../.esedre/esedre.json'),
  ];

  const esedrePath = esedrePathCandidates.find((p) => fs.existsSync(p));
  const esedreConfigPath = esedreConfigCandidates.find((p) => fs.existsSync(p));
  let esedre = null;

  if (isEsedreDisabled) {
    console.log('📌 [Esedre] Daemon skipped (--no-esedre active).\n');
  } else if (!esedrePath || !esedreConfigPath) {
    // Project does not have Esedre configured or built; skip silently
  } else {
    const portBusy = await isPortInUse(5674);
    if (portBusy) {
      console.log('⚡ [Esedre] Existing server detected on port 5674. Reusing running daemon.\n');
    } else {
      esedre = spawn(process.execPath, [esedrePath, 'start', '--foreground'], {
        stdio: 'inherit',
        shell: false,
      });
      esedre.on('error', (err) => {
        console.error('⚠️ [Esedre] Failed to start daemon:', err.message);
      });
    }
  }

  // 7. Handle Clean Termination
  let isShuttingDown = false;
  const cleanup = () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log('\n🛑 [Esedre] Shutting down Vite, Esedre, and Cloudflare Tunnel...');
    try {
      if (process.platform === 'win32') {
        if (vite.pid) spawn('taskkill', ['/pid', String(vite.pid), '/f', '/t'], { shell: false });
        if (tunnel.pid) spawn('taskkill', ['/pid', String(tunnel.pid), '/f', '/t'], { shell: false });
        if (esedre && esedre.pid) spawn('taskkill', ['/pid', String(esedre.pid), '/f', '/t'], { shell: false });
      } else {
        vite.kill('SIGINT');
        tunnel.kill('SIGINT');
        if (esedre) esedre.kill('SIGINT');
      }
    } catch {
      // Ignore cleanup error on exit
    }
    process.exit(0);
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
  process.on('SIGQUIT', cleanup);
}

main().catch((err) => {
  console.error('Fatal error starting dev tunnel:', err);
  process.exit(1);
});
