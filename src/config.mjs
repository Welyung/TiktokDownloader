// 应用路径与常量
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const COVERS_DIR = path.join(DATA_DIR, 'covers');
export const TMP_DIR = path.join(DATA_DIR, 'tmp');
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const FFMPEG = path.join(ROOT, 'vendor', 'ffmpeg', 'ffmpeg.exe');
export const BROWSER_PROFILE_DIR = path.join(DATA_DIR, 'browser-profile');
export const UI_PROFILE_DIR = path.join(DATA_DIR, 'ui-profile');
export const RUNTIME_FILE = path.join(DATA_DIR, 'runtime.json');
export const LOG_FILE = path.join(DATA_DIR, 'app.log');

export const VERSION = '1.2.0';
export const APP_ID = 'douyin-audio-downloader';
