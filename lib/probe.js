'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const IS_WIN = process.platform === 'win32';
const exeCache = new Map();

function sysExe(name) {
  if (exeCache.has(name)) return exeCache.get(name);
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const candidate = path.join(root, 'System32', name);
  const resolved = fs.existsSync(candidate) ? candidate : name;
  exeCache.set(name, resolved);
  return resolved;
}

function probePort(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.connect(port, host);
  });
}

function resolvePortOwner(port) {
  return new Promise((resolve) => {
    const args = IS_WIN ? ['-ano', '-p', 'tcp'] : ['-ano'];
    let out = '';
    let proc;
    try {
      proc = spawn(sysExe('netstat.exe'), args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      });
    } catch (err) {
      resolve(null);
      return;
    }
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      if (out.length < 4 * 1024 * 1024) out += chunk;
    });
    proc.on('error', () => resolve(null));
    proc.on('close', () => {
      const pattern = new RegExp(
        '^\\s*(TCP|tcp)\\s+\\S*[:.]' + port + '\\s+\\S+\\s+(LISTEN|LISTENING)\\s+(\\d+)',
        'gm'
      );
      let match;
      while ((match = pattern.exec(out)) !== null) {
        const pid = Number(match[3]);
        if (pid) {
          resolve(pid);
          return;
        }
      }
      resolve(null);
    });
  });
}

function resolveProcessName(pid) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(
        sysExe('tasklist.exe'),
        ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      );
    } catch (err) {
      resolve(null);
      return;
    }
    let out = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      if (out.length < 1024 * 1024) out += chunk;
    });
    proc.on('error', () => resolve(null));
    proc.on('close', () => {
      const line = (out.trim().split(/\r?\n/)[0] || '').trim();
      const match = line.match(/^"([^"]+)"/);
      resolve(match ? match[1] : null);
    });
  });
}

module.exports = { IS_WIN, sysExe, probePort, resolvePortOwner, resolveProcessName };
