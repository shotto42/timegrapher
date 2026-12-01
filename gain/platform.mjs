import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { findInput } from './controller.mjs';

const exec = promisify(execFile);
const path = file => fileURLToPath(new URL(file, import.meta.url));

function nativeProcess(command, args) {
  const child = spawn(command, args, { detached: process.platform !== 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  let pending;
  let diagnostic = '';
  let unavailable;
  const fail = error => {
    unavailable = error;
    if (!pending) return;
    clearTimeout(pending.timer);
    const { reject } = pending;
    pending = null;
    reject(error);
  };
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-1600); });
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('close', () => fail(new Error(diagnostic.trim() || 'The microphone gain helper exited.')));
  lines.on('line', line => {
    if (!pending) return;
    try {
      const result = JSON.parse(line);
      clearTimeout(pending.timer);
      const { resolve, reject } = pending;
      pending = null;
      if (result.error) reject(new Error(result.error));
      else resolve(result.data);
    } catch (error) {
      fail(error);
    }
  });
  return {
    request(action, endpoint, levels) {
      if (unavailable) return Promise.reject(unavailable);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          fail(new Error('The microphone gain helper did not respond.'));
          child.kill();
        }, action === 'list' ? 30000 : 3500);
        pending = { resolve, reject, timer };
        child.stdin.write(`${JSON.stringify({ action, endpoint, levels })}\n`);
      });
    },
    close() { child.stdin.end(); },
  };
}

async function systemInput(command, args, label, role) {
  const helper = nativeProcess(command, args);
  try {
    const input = findInput(await helper.request('list'), label, role);
    return {
      read: () => helper.request('read', input.id),
      write: levels => helper.request('write', input.id, levels),
      close: () => helper.close(),
    };
  } catch (error) {
    helper.close();
    throw error;
  }
}

async function cli(command, ...args) {
  const { stdout } = await exec(command, args, { timeout: 3500, env: { ...process.env, LC_ALL: 'C' } });
  return stdout.trim();
}

async function pulseInput(label, role) {
  const sources = async () => JSON.parse(await cli('pactl', '-f', 'json', 'list', 'sources'));
  const defaultId = await cli('pactl', 'get-default-source');
  const inputs = (await sources()).filter(source => !source.name.endsWith('.monitor')).map(source => ({
    id: source.name, name: source.description, default: source.name === defaultId,
  }));
  const { id } = findInput(inputs, label, role);
  const volumeUnit = 65536;
  return {
    async read() {
      const source = (await sources()).find(entry => entry.name === id);
      if (!source?.volume) throw new Error('The microphone no longer exposes input gain.');
      return Object.values(source.volume).map(channel => channel.value / volumeUnit);
    },
    write: levels => cli('pactl', 'set-source-volume', id, ...levels.map(level => String(Math.round(level * volumeUnit)))),
    close() {},
  };
}

async function pipeWireInput(label, role) {
  const nodes = JSON.parse(await cli('pw-dump'));
  const defaultId = (await cli('wpctl', 'inspect', '@DEFAULT_AUDIO_SOURCE@').catch(() => '')).match(/^id (\d+)/m)?.[1];
  const inputs = nodes.filter(node => node.type === 'PipeWire:Interface:Node' && node.info?.props?.['media.class'] === 'Audio/Source')
    .map(node => ({
      id: String(node.id), name: node.info.props['node.description'] || node.info.props['node.nick'],
      default: String(node.id) === defaultId, serial: node.info.props['object.serial'],
    }));
  const { id, serial } = findInput(inputs.filter(input => input.name), label, role);
  async function checkInput() {
    const [node] = JSON.parse(await cli('pw-dump', id));
    if (node?.info?.props?.['object.serial'] !== serial || !node || serial == null) {
      throw new Error('The PipeWire microphone was disconnected.');
    }
  }
  return {
    async read() {
      await checkInput();
      const volume = (await cli('wpctl', 'get-volume', id)).match(/Volume:\s+(\d+(?:\.\d+)?)/);
      if (!volume) throw new Error('The microphone no longer exposes input gain.');
      return [Number(volume[1])];
    },
    async write([level]) {
      await checkInput();
      await cli('wpctl', 'set-volume', id, level.toFixed(3));
    },
    close() {},
  };
}

export async function openInput(label, role) {
  if (process.platform === 'win32') {
    return systemInput('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', path('windows.ps1')], label, role);
  }
  if (process.platform === 'darwin') {
    try {
      await cli('/usr/bin/xcode-select', '-p');
    } catch {
      throw new Error('Install Apple’s Command Line Tools to enable system input gain.');
    }
    return systemInput('/usr/bin/swift', [path('macos.swift')], label, role);
  }
  if (process.platform === 'linux') {
    try {
      return await pulseInput(label, role);
    } catch {
      try {
        return await pipeWireInput(label, role);
      } catch (error) {
        if (error.code == null) throw error;
        throw new Error('System input gain needs PulseAudio (pactl) or PipeWire (wpctl and pw-dump).');
      }
    }
  }
  throw new Error('Automatic system input gain is unavailable on this operating system.');
}
