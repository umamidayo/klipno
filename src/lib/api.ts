import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import type { Project } from "./project";

export interface Settings {
  clipsDir: string;
  replaySeconds: number;
  fps: number;
  captureMode: CaptureMode;
  rateControl: "quality" | "bitrate";
  bitrateMbps: number;
  quality: "low" | "medium" | "high" | "ultra";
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
  micHighPass: boolean;
  micNoiseSuppression: boolean;
  micGate: boolean;
  micGateThresholdDb: number;
  systemVolume: number;
  systemAudioDevice: string;
  storageLimitGb: number;
  maxClipAgeDays: number;
  hotkey: string;
  showOverlay: boolean;
  bufferLocation: "disk" | "memory";
  separateAudioTracks: boolean;
  launchAtStartup: boolean;
  startMinimized: boolean;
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
  buffered: number;
  replaySeconds: number;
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
}

export interface MediaInfo {
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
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
}

export const micParamsOf = (s: Settings): MicParams => ({
  highPass: s.micHighPass,
  suppression: s.micNoiseSuppression,
  gate: s.micGate,
  gateThresholdDb: s.micGateThresholdDb,
  volume: s.micVolume,
});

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
}

export const api = {
  getSettings: () => invoke<Settings>("get_settings"),
  saveSettings: (settings: Settings) => invoke<Settings>("save_settings", { settings }),
  getStatus: () => invoke<Status>("get_status"),
  setCaptureMode: (mode: CaptureMode) => invoke<void>("set_capture_mode", { mode }),
  /** Same as the hotkey; the result arrives as a clip-saved / clip-error event. */
  saveClip: () => invoke<void>("save_clip"),
  previewSound: (sound: ClipSound, path: string, volume: number) => invoke<void>("preview_sound", { sound, path, volume }),
  listSounds: () => invoke<SoundFile[]>("list_sounds"),
  soundPeaks: (path: string) => invoke<{ duration: number; peaks: number[] }>("sound_peaks", { path }),
  allowSoundPreview: (path: string) => invoke<void>("allow_sound_preview", { path }),
  importSound: (path: string, start: number, length: number) => invoke<SoundFile>("import_sound", { path, start, length }),
  removeSound: (path: string) => invoke<void>("remove_sound", { path }),
  listClips: () => invoke<Clip[]>("list_clips"),
  setFavorite: (path: string, on: boolean) => invoke<void>("set_favorite", { path, on }),
  clipDurations: (paths: string[]) => invoke<number[]>("clip_durations", { paths }),
  /** Progress for both arrives as `edit-progress` events ({ pct, label }). */
  autoMontage: (request: { clips: string[]; music: string; beatsPerClip: number; gameAudio: boolean; title: Project["title"]; accent: string }) =>
    invoke<Project>("auto_montage", { request }),
  exportProject: (project: Project, name: string) => invoke<string>("export_project", { project, name }),
  soundLibrary: () => invoke<LibraryFile[]>("sound_library"),
  addSoundFolder: (path: string) => invoke<void>("add_sound_folder", { path }),
  removeSoundFolder: (path: string) => invoke<void>("remove_sound_folder", { path }),
  listMedia: () => invoke<LibraryFile[]>("list_media"),
  importMedia: (paths: string[]) => invoke<void>("import_media", { paths }),
  removeMedia: (path: string) => invoke<void>("remove_media", { path }),
  importMusic: (path: string) => invoke<void>("import_music", { path }),
  removeMusic: (path: string) => invoke<void>("remove_music", { path }),
  clipMeta: (path: string) => invoke<ClipMeta>("clip_meta", { path }),
  timelineAssets: (path: string) => invoke<TimelineAssets>("timeline_assets", { path }),
  deleteClips: (paths: string[]) => invoke<void>("delete_clips", { paths }),
  renameClip: (path: string, name: string) => invoke<string>("rename_clip", { path, name }),
  showInFolder: (path: string) => invoke<void>("show_in_folder", { path }),
  openClipsFolder: () => invoke<void>("open_clips_folder"),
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
  micTestStart: (device: string, params: MicParams) => invoke<void>("mic_test_start", { device, params }),
  micTestUpdate: (params: MicParams) => invoke<void>("mic_test_update", { params }),
  micTestStop: () => invoke<void>("mic_test_stop"),
  micTestRecord: (seconds: number) => invoke<{ original: string; processed: string }>("mic_test_record", { seconds }),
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
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  if (d < 86400 * 7) return `${Math.floor(d / 86400)}d ago`;
  return new Date(ms).toLocaleDateString();
}

export function errText(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
}

export function prettyHotkey(h: string): string {
  return h.replace(/Key([A-Z])/g, "$1").replace(/Digit(\d)/g, "$1");
}
