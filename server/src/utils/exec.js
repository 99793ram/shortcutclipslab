import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { hasYtDlp, resolveFfmpeg, resolveYtDlp } from './binaries.js';

/**
 * Resolve a binary from PATH or common install locations.
 * @param {string} binary
 * @returns {string|null}
 */
export function resolveBinary(binary) {
  if (binary === 'ffmpeg') {
    return resolveFfmpeg();
  }
  if (binary === 'yt-dlp') {
    return resolveYtDlp().command;
  }
  if (binary === 'ffprobe') {
    const ffmpeg = resolveFfmpeg();
    if (ffmpeg && ffmpeg !== 'ffmpeg') {
      const sibling = path.join(
        path.dirname(ffmpeg),
        process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
      );
      try {
        fs.accessSync(sibling, fs.constants.R_OK);
        return sibling;
      } catch {
        // fall through
      }
    }
  }
  const home = os.homedir();
  const candidates = [
    binary,
    path.join(home, '.local', 'bin', binary),
    path.join('/usr/local/bin', binary),
    path.join('/usr/bin', binary),
  ];
  for (const candidate of candidates) {
    try {
      if (candidate.includes(path.sep)) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // continue
    }
  }
  return binary;
}

/**
 * Run a command and capture stdout/stderr.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number }} [options]
 * @returns {Promise<{ stdout: string, stderr: string, code: number }>}
 */
export function run(command, args = [], options = {}) {
  const { cwd, env, timeoutMs = 0, onStdout, onStderr } = options;
  let resolved = resolveBinary(command);
  let finalArgs = args;

  // Prefer venv `python -m yt_dlp` so Chrome cookie decryption works.
  if (command === 'yt-dlp') {
    const ytdlp = resolveYtDlp();
    resolved = ytdlp.command;
    finalArgs = [...ytdlp.prefixArgs, ...args];
  }

  return new Promise((resolve, reject) => {
    const child = spawn(resolved, finalArgs, {
      cwd,
      env: { ...process.env, ...env },
      shell: false,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer;

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
    }

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      if (onStdout) {
        Promise.resolve(onStdout(text)).catch(() => {});
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      if (onStderr) {
        Promise.resolve(onStderr(text)).catch(() => {});
      }
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Command timed out: ${command} ${args.join(' ')}`));
        return;
      }
      resolve({ stdout, stderr, code: code ?? 1 });
    });
  });
}

/**
 * Check whether a CLI binary is available on PATH or common locations.
 * @param {string} binary
 */
export async function hasBinary(binary) {
  if (binary === 'ffmpeg') {
    try {
      const p = resolveFfmpeg();
      if (p && p !== 'ffmpeg') {
        fs.accessSync(p, fs.constants.X_OK);
        return true;
      }
    } catch {
      // fall through
    }
  }
  if (binary === 'yt-dlp') {
    return hasYtDlp();
  }
  const home = os.homedir();
  const candidates = [
    path.join(home, '.local', 'bin', binary),
    path.join('/usr/local/bin', binary),
    path.join('/usr/bin', binary),
  ];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  try {
    const finder = process.platform === 'win32' ? 'where.exe' : 'which';
    const result = await run(finder, [binary]);
    return result.code === 0 && result.stdout.trim().length > 0;
  } catch {
    return false;
  }
}
