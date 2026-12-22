import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import type { Project } from "./project";
import { lang, t } from "./i18n";

export interface Settings {
  clipsDir: string;
  replaySeconds: number;
  fps: number;
  captureMode: CaptureMode;
  rateControl: "quality" | "bitrate";
  bitrateMbps: number;
  quality: "potato" | "low" | "medium" | "high" | "ultra";
  codec: "h264" | "hevc" | "av1";
  encoder: "auto" | "nvenc" | "amf" | "qsv" | "x264";
  monitor: number;
  gameCapture: "window" | "monitor";
  outputHeight: number;
  captureCursor: boolean;
  systemAudio: boolean;
  micEnabled: boolean;
  micDevice: string;
  micVolume: number;
  /** Master switch for the mic effects; off = the raw mic. */
  micEffects: boolean;
  /** AAC bitrate per audio track, kbit/s. */
  audioKbps: number;
  micHighPass: boolean;
  micNoiseSuppression: boolean;
  micGate: boolean;
  micGateThresholdDb: number;
  micMode: "always" | "push" | "toggle";
  micBinds: string[];
  systemVolume: number;
  systemAudioDevice: string;
  storageLimitGb: number;
  /** Remove the oldest clips to stay under the limits; off = clipping stops at the size limit. */
  autoCleanup: boolean;
  maxClipAgeDays: number;
  hotkey: string;
  screenshotHotkey: string;
  areaHotkey: string;
  preferredHotkey: string;
  screenshotMode: "fullscreen" | "area";
  screenshotDelay: number;
  screenshotDelayScope: "both" | "fullscreen" | "area";
  screenshotCountdown: boolean;
  rememberArea: boolean;
  screenshotFormat: "png" | "jpg" | "webp";
  screenshotHeight: number;
  screenshotDir: string;
  screenshotCursor: boolean;
  screenshotSound: boolean;
  screenshotSoundKind: ClipSound;
  screenshotSoundPath: string;
  screenshotSoundVolume: number;
  screenshotCopy: boolean;
  screenshotAfter: "save" | "view" | "edit";
  showOverlay: boolean;
  bufferLocation: "disk" | "memory";
  separateAudioTracks: boolean;
  launchAtStartup: boolean;
  startMinimized: boolean;
  autoUpdateCheck: boolean;
  organizeByApp: boolean;
  playSoundOnSave: boolean;
  clipSound: ClipSound;
  clipSoundVolume: number;
  clipSoundPath: string;
  closeToTray: boolean;
  ffmpegPath: string;
  /** Preset id or "custom:<id>". */
  theme: string;
  /** "#rrggbb" accent override; "" = the theme's own. */
  accent: string;
  customThemes: CustomTheme[];
  onboarded: boolean;
  lastSeenVersion: string;
  soundFolders: string[];
  /** UI language code; "" = follow Windows. */
  language: string;
  /** Other apps' clip folders shown in the Library where they are. */
  linkedFolders: string[];
}

export interface CustomTheme {
  id: string;
  name: string;
  colors: Record<string, string>;
}

export type CaptureMode = "games" | "desktop" | "off";
export type ClipSound = "chime" | "pop" | "marimba" | "shutter" | "coin" | "custom";
/** Built-in sounds; custom ones come from the sound library (`listSounds`). */
export const CLIP_SOUNDS: { id: Exclude<ClipSound, "custom">; label: string; desc: string }[] = [
  { id: "chime", label: "Chime", desc: "Bright two-note bell" },
  { id: "marimba", label: "Marimba", desc: "Soft, low wooden notes" },
  { id: "pop", label: "Pop", desc: "One quick bubble pop" },
  { id: "coin", label: "Arcade", desc: "Retro power-up arpeggio" },
  { id: "shutter", label: "Shutter", desc: "Camera click" },
];

export interface SoundFile {
  name: string;
  path: string;
}

export interface Status {
  running: boolean;
  mode: CaptureMode;
  target: string | null;
  /** The recorded game's exe (null for Desktop). */
  targetExe: string | null;
  buffered: number;
  replaySeconds: number;
  /** Display recorded in Desktop mode. */
  monitor: number;
  backend: string;
  error: string | null;
  ffmpegVersion: string | null;
  backends: string[];
  hotkey: string;
  hotkeyError: string | null;
}

export interface Clip {
  path: string;
  name: string;
  folder: string;
  size: number;
  modified: number;
  favorite: boolean;
  /** In a linked folder (another app's clips): never removed by automatic cleanup. */
  linked: boolean;
}

export interface ImportResult {
  imported: number;
  failed: string[];
  /** Not imported because it stopped early (untouched where they were). */
  left: number;
  stopped: "cancelled" | "space" | null;
}

export interface ImportScan {
  count: number;
  bytes: number;
  folders: string[];
  /** Bytes the library's drive needs to copy / move them (a move on the same drive needs none). */
  needCopy: number;
  needMove: number;
  /** Usable free bytes there (2 GB is kept free for recording); null if unknown. */
  free: number | null;
}

export interface MediaInfo {
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  /** Klipno's separate-tracks clips have 3: game + mic, game, mic. */
  audioTracks: number;
  videoCodec: string;
  size: number;
}

export interface ClipMeta {
  thumb: string | null;
  info: MediaInfo;
}

export interface TimelineAssets {
  filmstrip: string | null;
  frames: number;
  waveform: string | null;
  /** Key/mouse presses per 0.5 s, the last ending at the clip's end ("3,0,5,…"); null if not recorded. */
  input: string | null;
}

export interface Monitor {
  index: number;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
}

export interface MicParams {
  highPass: boolean;
  suppression: boolean;
  gate: boolean;
  gateThresholdDb: number;
  volume: number;
}

export interface MicLevels {
  inputDb: number;
  levelDb: number;
  outputDb: number;
  gateOpen: boolean;
  /** Push-to-talk / toggle: whether the bind lets the mic through right now. */
  bindOpen: boolean;
}

export const micParamsOf = (s: Settings): MicParams => ({
  highPass: s.micEffects && s.micHighPass,
  suppression: s.micEffects && s.micNoiseSuppression,
  gate: s.micEffects && s.micGate,
  gateThresholdDb: s.micGateThresholdDb,
  volume: s.micVolume,
});

export interface Screenshot {
  game: string;
  favorite: boolean;
  path: string;
  name: string;
  size: number;
  modified: number;
}

export interface Game {
  exe: string;
  name: string;
  path: string;
  enabled: boolean;
  manual: boolean;
  lastSeen: number;
}

export interface RunningApp {
  exe: string;
  path: string;
  title: string;
}

/** A file in the edit library (imported media, or a song/sound from the Sounds library). */
export interface LibraryFile {
  name: string;
  path: string;
  /** Source folder label ("Imported", "Media", or the sound folder's name). */
  folder: string;
}

export interface ExportRequest {
  input: string;
  segments: { start: number; end: number }[];
  speed: number;
  volume: number;
  mute: boolean;
  aspect: string;
  cropPos: number;
  outputHeight: number;
  mode: "fast" | "precise";
  name?: string;
  /** Fit under this many MB (compressed export). */
  targetMb?: number;
  /** Replace the original file instead of saving a copy. */
  replaceOriginal?: boolean;
  /** Lower frame rate (0 = the source's). */
  fps?: number;
  /** Fade from and to black (and silence) at the start and end. */
  fade?: boolean;
  /** Flip the picture left-right. */
  mirror?: boolean;
  /** Audio track to keep (0 = game + mic, 1 = game, 2 = mic in separate-tracks clips). */
  audioTrack?: number;
}

export const api = {
  getSettings: () => invoke<Settings>("get_settings"),
  saveSettings: (settings: Settings) => invoke<Settings>("save_settings", { settings }),
  /** What saving these cleanup limits (0 = off) would send to the Recycle Bin right away. */
  cleanupPreview: (autoCleanup: boolean, storageLimitGb: number, maxClipAgeDays: number) =>
    invoke<{ count: number; bytes: number; free: number | null }>("cleanup_preview", { autoCleanup, storageLimitGb, maxClipAgeDays }),
  getStatus: () => invoke<Status>("get_status"),
  setCaptureMode: (mode: CaptureMode) => invoke<void>("set_capture_mode", { mode }),
  setReplaySeconds: (secs: number) => invoke<void>("set_replay_seconds", { secs }),
  setMonitor: (index: number) => invoke<void>("set_monitor", { index }),
  /** Same as the hotkey; the result arrives as a clip-saved / clip-error event. */
  saveClip: () => invoke<void>("save_clip"),
  setScreenshotOptions: (mode: Settings["screenshotMode"], delay: number, scope: Settings["screenshotDelayScope"]) =>
    invoke<Settings>("set_screenshot_options", { mode, delay, scope }),
  takeScreenshot: () => invoke<void>("take_screenshot"),
  openSavedScreenshot: (path: string, edit: boolean) => invoke<void>("open_saved_screenshot", { path, edit }),
  copyScreenshots: (paths: string[]) => invoke<void>("copy_screenshots", { paths }),
  deleteScreenshots: (paths: string[]) => invoke<void>("delete_screenshots", { paths }),
  favoriteScreenshots: (paths: string[], on: boolean) => invoke<void>("favorite_screenshots", { paths, on }),
  renameScreenshot: (path: string, name: string) => invoke<string>("rename_screenshot", { path, name }),
  saveScreenshotEdit: (path: string, data: Uint8Array, overwrite: boolean) => invoke<string>("save_screenshot_edit", { path, data: Array.from(data), overwrite }),
  listScreenshots: () => invoke<Screenshot[]>("list_screenshots"),
  openScreenshotsFolder: () => invoke<void>("open_screenshots_folder"),
  previewSound: (sound: ClipSound, path: string, volume: number) => invoke<void>("preview_sound", { sound, path, volume }),
  listSounds: () => invoke<SoundFile[]>("list_sounds"),
  soundPeaks: (path: string) => invoke<{ duration: number; peaks: number[] }>("sound_peaks", { path }),
  allowSoundPreview: (path: string) => invoke<void>("allow_sound_preview", { path }),
  importSound: (path: string, start: number, length: number) => invoke<SoundFile>("import_sound", { path, start, length }),
  removeSound: (path: string) => invoke<void>("remove_sound", { path }),
  listClips: () => invoke<Clip[]>("list_clips"),
  setFavorite: (path: string, on: boolean) => invoke<void>("set_favorite", { path, on }),
  clipDurations: (paths: string[]) => invoke<number[]>("clip_durations", { paths }),
  /** Each clip's key/mouse activity: presses per 0.5 s, the last ending at the clip's end ("3,0,5,…"); null if not recorded. */
  clipInputs: (paths: string[]) => invoke<(string | null)[]>("clip_inputs", { paths }),
  /** Progress for both arrives as `edit-progress` events ({ pct, label }). */
  autoMontage: (request: { clips: string[]; music: string; beatsPerClip: number; gameAudio: boolean; title: Project["title"]; accent: string }) =>
    invoke<unknown>("auto_montage", { request }),
  exportProject: (project: Project, name: string, options?: { quality: string; codec: string; audioKbps: number }) => invoke<string>("export_project", { project, name, options }),
  soundLibrary: () => invoke<LibraryFile[]>("sound_library"),
  addSoundFolder: (path: string) => invoke<void>("add_sound_folder", { path }),
  removeSoundFolder: (path: string) => invoke<void>("remove_sound_folder", { path }),
  listMedia: () => invoke<LibraryFile[]>("list_media"),
  importMedia: (paths: string[]) => invoke<void>("import_media", { paths }),
  removeMedia: (path: string) => invoke<void>("remove_media", { path }),
  /** Returns where the copy went. */
  importMusic: (path: string) => invoke<string>("import_music", { path }),
  removeMusic: (path: string) => invoke<void>("remove_music", { path }),
  clipMeta: (path: string) => invoke<ClipMeta>("clip_meta", { path }),
  timelineAssets: (path: string) => invoke<TimelineAssets>("timeline_assets", { path }),
  deleteClips: (paths: string[]) => invoke<void>("delete_clips", { paths }),
  renameClip: (path: string, name: string) => invoke<string>("rename_clip", { path, name }),
  showInFolder: (path: string) => invoke<void>("show_in_folder", { path }),
  openClipsFolder: () => invoke<void>("open_clips_folder"),
  /** Opens any folder in Explorer. */
  openFolder: (path: string) => invoke<void>("open_folder", { path }),
  deleteSoundFile: (path: string) => invoke<void>("delete_sound_file", { path }),
  /** Which of these files still exist. */
  filesExist: (paths: string[]) => invoke<boolean[]>("files_exist", { paths }),
  checkUpdate: () => invoke<UpdateInfo>("check_update"),
  /** Downloads, checks and runs the new installer; Klipno closes and the installer reopens it. */
  installUpdate: (u: UpdateInfo) => invoke<void>("install_update", { setupUrl: u.setupUrl, checksumUrl: u.checksumUrl }),
  listFonts: () => invoke<{ family: string; style: string; file: string }[]>("list_fonts"),
  /** Loudest sample of every 20 ms (50 per second), 0..1; empty without sound. */
  audioPeaks: (path: string) => invoke<number[]>("audio_peaks", { path }),
  listProjects: () => invoke<{ name: string; modified: number }[]>("list_projects"),
  /** Returns the name it was saved under (cleaned up for use as a file name). */
  saveProject: (name: string, data: string) => invoke<string>("save_project", { name, data }),
  loadProject: (name: string) => invoke<string>("load_project", { name }),
  deleteProject: (name: string) => invoke<void>("delete_project", { name }),
  importSources: () => invoke<[string, string][]>("import_sources"),
  importScan: (source: string) => invoke<ImportScan>("import_scan", { source }),
  /** Progress arrives as "import-progress" events: [done, total]. `left`: not imported because it stopped early. */
  importClips: (source: string, copy: boolean) => invoke<ImportResult>("import_clips", { source, copy }),
  /** The running import's [done, total], or null. */
  importStatus: () => invoke<[number, number] | null>("import_status"),
  /** Stops the running import safely after (or in the middle of) the current clip. */
  cancelImport: () => invoke<void>("cancel_import"),
  /** Shows a folder's clips in the Library where they are. */
  linkFolder: (path: string) => invoke<void>("link_folder", { path }),
  exportClip: (request: ExportRequest) => invoke<string>("export_clip", { request }),
  listMonitors: () => invoke<Monitor[]>("list_monitors"),
  listMics: () => invoke<string[]>("list_mics"),
  listOutputs: () => invoke<string[]>("list_outputs"),
  openLogsFolder: () => invoke<void>("open_logs_folder"),
  listGames: () => invoke<Game[]>("list_games"),
  runningApps: () => invoke<RunningApp[]>("running_apps"),
  addGame: (path: string) => invoke<Game>("add_game", { path }),
  updateGame: (exe: string, patch: { enabled?: boolean; name?: string }) => invoke<void>("update_game", { exe, ...patch }),
  removeGame: (exe: string) => invoke<void>("remove_game", { exe }),
  testOverlay: () => invoke<void>("test_overlay"),
  micTestStart: (device: string, params: MicParams, mode: string, keys: string[]) => invoke<void>("mic_test_start", { device, params, mode, keys }),
  micTestUpdate: (params: MicParams) => invoke<void>("mic_test_update", { params }),
  /** The push-to-talk / toggle mode and keys on screen, for the running test. */
  micTestBinds: (mode: string, keys: string[]) => invoke<void>("mic_test_binds", { mode, keys }),
  micTestStop: () => invoke<void>("mic_test_stop"),
  micTestRecordStart: () => invoke<void>("mic_test_record_start"),
  /** Returns the take's length in seconds. */
  micTestRecordStop: () => invoke<number>("mic_test_record_stop"),
  /** The last take with these settings applied: a WAV to play. */
  micTestRender: (params: MicParams) => invoke<string>("mic_test_render", { params }),
};

export const fileUrl = (p: string) => convertFileSrc(p);

/** Probed metadata by path + mtime (an overwritten clip gets a new key), shared by every view. */
export const metaCache = new Map<string, ClipMeta>();
export const metaKey = (c: Clip) => `${c.path}|${c.modified}`;
export async function cachedClipMeta(c: Clip): Promise<ClipMeta> {
  const hit = metaCache.get(metaKey(c));
  if (hit) return hit;
  const m = await api.clipMeta(c.path);
  metaCache.set(metaKey(c), m);
  return m;
}

export function fmtTime(s: number, withMs = false): string {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  const whole = Math.floor(sec).toString().padStart(2, "0");
  if (!withMs) return `${m}:${whole}`;
  return `${m}:${whole}.${Math.floor((sec % 1) * 10)}`;
}

/** Auto-named clips ("Guild Wars 2 2026-11-24 15-50-22 (2)") show as just the game; renamed ones as-is. */
export function clipTitle(c: Clip): string {
  return c.name.match(/^(.+) \d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}(?: \(\d+\))?$/)?.[1] ?? c.name;
}

/** "3h 12m", "42m", "38s". */
export function fmtDuration(s: number): string {
  if (s < 60) return `${Math.round(s)}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** Folder Klipno writes montages to; they're not counted as clips in stats or today's montage. */
export const MONTAGE_FOLDER = "Montages";

export function fmtSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export function fmtAgo(ms: number): string {
  const d = (Date.now() - ms) / 1000;
  if (d < 60) return t("just now");
  if (d < 3600) return t("{n}m ago", { n: Math.floor(d / 60) });
  if (d < 86400) return t("{n}h ago", { n: Math.floor(d / 3600) });
  if (d < 86400 * 7) return t("{n}d ago", { n: Math.floor(d / 86400) });
  return new Date(ms).toLocaleDateString(lang());
}

export interface UpdateInfo {
  current: string;
  latest: string;
  available: boolean;
  notes: string;
  page: string;
  setupUrl: string | null;
  checksumUrl: string | null;
  size: number;
}

export function errText(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
}

export function prettyHotkey(h: string): string {
  return h
    .replace(/Key([A-Z])/g, "$1")
    .replace(/Digit(\d)/g, "$1")
    .replace(/(Control|Shift|Alt|Meta)(Left|Right)/g, (_, k, side) => `${side} ${k === "Control" ? "Ctrl" : k === "Meta" ? "Win" : k}`)
    .replace(/Mouse(\d)/g, "Mouse $1");
}
