import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(__dirname, '../..');
const IS_WIN = process.platform === 'win32';
const DATA_COOKIES = path.resolve(SERVER_ROOT, '../data/youtube.cookies.txt');
const SERVER_COOKIES = path.resolve(SERVER_ROOT, 'youtube.cookies.txt');

let cachedFfmpeg = null;
let cachedNode = null;
let cachedYtDlp = null;
let cachedCookieArgs = null;
let cachedPython = null;

function fileExists(p) {
  try {
    fs.accessSync(p, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** On Windows, X_OK is unreliable — existence + file is enough. */
function isRunnable(p) {
  if (!p || !fileExists(p)) return false;
  if (IS_WIN) return true;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pythonCandidates() {
  const list = [];
  if (process.env.LOCALCLIP_PYTHON) list.push(process.env.LOCALCLIP_PYTHON);
  // Native Windows venv
  list.push(path.join(SERVER_ROOT, '.venv', 'Scripts', 'python.exe'));
  // Linux / WSL / Git-Bash style venv
  list.push(path.join(SERVER_ROOT, '.venv', 'bin', 'python'));
  list.push(path.join(SERVER_ROOT, '.venv', 'bin', 'python3'));
  if (IS_WIN) {
    list.push('C:\\Python315\\python.exe');
    list.push('C:\\Python314\\python.exe');
    list.push('C:\\Python313\\python.exe');
    list.push('C:\\Python312\\python.exe');
    list.push(path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python312', 'python.exe'));
    list.push(path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python313', 'python.exe'));
    list.push('py');
    list.push('python');
  } else {
    list.push('python3');
    list.push('python');
  }
  return list;
}

/**
 * Prefer a Python that can `import yt_dlp` (and ideally imageio_ffmpeg).
 */
export function resolvePython() {
  if (cachedPython && isRunnable(cachedPython)) return cachedPython;

  for (const candidate of pythonCandidates()) {
    if (candidate.includes(path.sep) && !fileExists(candidate)) continue;
    try {
      const out = spawnSync(
        candidate,
        ['-c', 'import yt_dlp; print("ok")'],
        { encoding: 'utf8', timeout: 15000, windowsHide: true }
      );
      if (out.status === 0 && (out.stdout || '').includes('ok')) {
        cachedPython = candidate;
        return cachedPython;
      }
    } catch {
      // try next
    }
  }
  cachedPython = IS_WIN ? 'python' : 'python3';
  return cachedPython;
}

/**
 * Prefer imageio-ffmpeg, then node ffmpeg packages, then PATH.
 */
export function resolveFfmpeg() {
  if (cachedFfmpeg && isRunnable(cachedFfmpeg)) return cachedFfmpeg;

  if (process.env.FFMPEG_PATH && isRunnable(process.env.FFMPEG_PATH)) {
    cachedFfmpeg = process.env.FFMPEG_PATH;
    return cachedFfmpeg;
  }

  // imageio-ffmpeg via whichever Python we can use
  for (const py of [resolvePython(), ...pythonCandidates()]) {
    try {
      const out = spawnSync(
        py,
        ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'],
        { encoding: 'utf8', timeout: 15000, windowsHide: true }
      );
      const p = (out.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop();
      if (out.status === 0 && p && isRunnable(p)) {
        cachedFfmpeg = p;
        return cachedFfmpeg;
      }
    } catch {
      // continue
    }
  }

  // npm packages shipped with the server
  const npmBins = [
    path.join(SERVER_ROOT, 'node_modules', 'ffmpeg-static', IS_WIN ? 'ffmpeg.exe' : 'ffmpeg'),
    path.join(
      SERVER_ROOT,
      'node_modules',
      '@ffmpeg-installer',
      'win32-x64',
      'ffmpeg.exe'
    ),
    path.join(SERVER_ROOT, 'node_modules', '@ffmpeg-installer', 'linux-x64', 'ffmpeg'),
  ];
  for (const p of npmBins) {
    if (isRunnable(p)) {
      cachedFfmpeg = p;
      return cachedFfmpeg;
    }
  }

  const home = os.homedir();
  const fallbacks = IS_WIN
    ? [
        path.join(home, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
        'C:\\ffmpeg\\bin\\ffmpeg.exe',
      ]
    : [
        path.join('/usr/bin', 'ffmpeg'),
        path.join('/usr/local/bin', 'ffmpeg'),
        path.join(home, '.local', 'bin', 'ffmpeg'),
      ];
  for (const p of fallbacks) {
    if (isRunnable(p)) {
      cachedFfmpeg = p;
      return cachedFfmpeg;
    }
  }

  cachedFfmpeg = 'ffmpeg';
  return cachedFfmpeg;
}

export function resolveNode() {
  if (cachedNode && isRunnable(cachedNode)) return cachedNode;
  if (process.env.NODE_BINARY && isRunnable(process.env.NODE_BINARY)) {
    cachedNode = process.env.NODE_BINARY;
    return cachedNode;
  }
  if (process.execPath && isRunnable(process.execPath)) {
    cachedNode = process.execPath;
    return cachedNode;
  }
  const candidates = IS_WIN
    ? []
    : [
        path.join(os.homedir(), '.nvm/versions/node/v22.22.3/bin/node'),
        '/usr/bin/node',
        '/usr/local/bin/node',
      ];
  for (const p of candidates) {
    if (p && isRunnable(p)) {
      cachedNode = p;
      return cachedNode;
    }
  }
  cachedNode = 'node';
  return cachedNode;
}

/**
 * Prefer `python -m yt_dlp` so Windows + venv installs both work.
 * @returns {{ command: string, prefixArgs: string[] }}
 */
export function resolveYtDlp() {
  if (cachedYtDlp) return cachedYtDlp;

  if (process.env.LOCALCLIP_YTDLP && isRunnable(process.env.LOCALCLIP_YTDLP)) {
    cachedYtDlp = { command: process.env.LOCALCLIP_YTDLP, prefixArgs: [] };
    return cachedYtDlp;
  }

  const py = resolvePython();
  try {
    const probe = spawnSync(py, ['-c', 'import yt_dlp; print("ok")'], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    if (probe.status === 0 && (probe.stdout || '').includes('ok')) {
      cachedYtDlp = { command: py, prefixArgs: ['-m', 'yt_dlp'] };
      return cachedYtDlp;
    }
  } catch {
    // fall through
  }

  const home = os.homedir();
  const bins = IS_WIN
    ? [
        path.join(SERVER_ROOT, '.venv', 'Scripts', 'yt-dlp.exe'),
        path.join(home, 'AppData', 'Local', 'Programs', 'Python', 'Python312', 'Scripts', 'yt-dlp.exe'),
        path.join(home, 'AppData', 'Roaming', 'Python', 'Python315', 'Scripts', 'yt-dlp.exe'),
        path.join(home, 'AppData', 'Roaming', 'Python', 'Python314', 'Scripts', 'yt-dlp.exe'),
        path.join(home, 'AppData', 'Roaming', 'Python', 'Python313', 'Scripts', 'yt-dlp.exe'),
      ]
    : [
        path.join(SERVER_ROOT, '.venv', 'bin', 'yt-dlp'),
        path.join(home, '.local', 'bin', 'yt-dlp'),
        '/usr/local/bin/yt-dlp',
        '/usr/bin/yt-dlp',
      ];
  for (const p of bins) {
    if (isRunnable(p)) {
      cachedYtDlp = { command: p, prefixArgs: [] };
      return cachedYtDlp;
    }
  }

  cachedYtDlp = { command: 'yt-dlp', prefixArgs: [] };
  return cachedYtDlp;
}

export function hasYtDlp() {
  const { command, prefixArgs } = resolveYtDlp();
  if (prefixArgs.includes('yt_dlp')) return true;
  if (command !== 'yt-dlp' && isRunnable(command)) return true;

  try {
    if (IS_WIN) {
      const where = spawnSync('where.exe', ['yt-dlp'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      return where.status === 0 && Boolean((where.stdout || '').trim());
    }
    const which = spawnSync('which', ['yt-dlp'], { encoding: 'utf8' });
    return which.status === 0 && Boolean((which.stdout || '').trim());
  } catch {
    return false;
  }
}

function detectBrowserForCookies() {
  const env =
    process.env.LOCALCLIP_COOKIES_FROM_BROWSER ||
    process.env.YTDLP_COOKIES_FROM_BROWSER ||
    '';
  if (env.trim()) return env.trim();

  if (IS_WIN) {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const winBrowsers = [
      ['chrome', path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')],
      ['edge', path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe')],
      ['brave', path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')],
      ['firefox', path.join(local, 'Mozilla Firefox', 'firefox.exe')],
    ];
    for (const [name, bin] of winBrowsers) {
      if (fileExists(bin)) return name;
    }
    return null;
  }

  const browsers = [
    ['chrome', '/usr/bin/google-chrome'],
    ['chrome', '/usr/bin/google-chrome-stable'],
    ['chromium', '/usr/bin/chromium'],
    ['chromium', '/usr/bin/chromium-browser'],
    ['edge', '/usr/bin/microsoft-edge'],
    ['firefox', '/usr/bin/firefox'],
    ['brave', '/usr/bin/brave-browser'],
  ];
  for (const [name, bin] of browsers) {
    if (isRunnable(bin)) return name;
  }
  return null;
}

function resolveCookieArgs() {
  if (cachedCookieArgs) return cachedCookieArgs;

  const cookieFile =
    process.env.LOCALCLIP_COOKIES ||
    process.env.YTDLP_COOKIES ||
    (fileExists(DATA_COOKIES) ? DATA_COOKIES : null) ||
    (fileExists(SERVER_COOKIES) ? SERVER_COOKIES : null);

  if (cookieFile) {
    cachedCookieArgs = ['--cookies', cookieFile];
    return cachedCookieArgs;
  }

  // Browser cookie decrypt is very slow / can hang on Windows (Chrome lock).
  // Only use it when explicitly requested.
  if (
    process.env.LOCALCLIP_NO_BROWSER_COOKIES === '1' ||
    (IS_WIN && process.env.LOCALCLIP_COOKIES_FROM_BROWSER !== '1' && !process.env.YTDLP_COOKIES_FROM_BROWSER)
  ) {
    cachedCookieArgs = [];
    return cachedCookieArgs;
  }

  const browser = detectBrowserForCookies();
  if (browser) {
    cachedCookieArgs = ['--cookies-from-browser', browser];
    return cachedCookieArgs;
  }

  cachedCookieArgs = [];
  return cachedCookieArgs;
}

/**
 * Common yt-dlp flags required for modern YouTube downloads.
 *
 * - fast/low: android+tv (quick, but SABR often caps at ~360p)
 * - hd: default clients + Node EJS challenge solver → real 720/1080/1440 DASH
 */
export function ytDlpBaseArgs(opts = {}) {
  const node = resolveNode();
  const ffmpeg = resolveFfmpeg();
  const hd = opts.hd === true;
  const fast = !hd && opts.fast !== false;
  const args = [
    '--ffmpeg-location',
    ffmpeg,
    '--socket-timeout',
    hd ? '30' : '20',
    '--no-playlist',
    ...resolveCookieArgs(),
  ];
  if (hd) {
    // Need JS runtime for full format ladder. Do not force android_* clients —
    // they often hit SABR and only expose 360p (or get skipped as unsupported).
    args.push(
      '--js-runtimes',
      `node:${node}`,
      '--remote-components',
      'ejs:github'
    );
  } else if (fast) {
    args.push('--extractor-args', 'youtube:player_client=android,tv,web');
  } else {
    args.push(
      '--js-runtimes',
      `node:${node}`,
      '--remote-components',
      'ejs:github'
    );
  }
  return args;
}
