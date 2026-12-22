/** Patch notes shown on Home after an update. Newest first; add an entry with every version bump. */
export interface Release {
  version: string;
  date: string;
  /** One-line summary shown as the card's headline. */
  headline: string;
  notes: { title: string; text: string }[];
}

export const CHANGELOG: Release[] = [
  {
    version: "0.13.2",
    date: "2026-12-21",
    headline: "Faster screenshots and improved background hotkeys",
    notes: [
      { title: "Background hotkeys", text: "In Games mode, screenshot hotkeys can capture the focused fullscreen app, including IDEs, while Klipno is minimized or in the tray. This does not add the app to automatic recording. Ignored apps and Off mode remain respected." },
      { title: "Faster screenshots", text: "Area and fullscreen captures use faster PNG compression. Original-size fullscreen PNGs now save directly without decoding and encoding the same image twice." },
    ],
  },
  {
    version: "0.13.1",
    date: "2026-12-21",
    headline: "Improved screenshot stability and recovery",
    notes: [
      { title: "Area capture recovery", text: "If the area selector stops responding, Klipno now cancels the selection after 15 seconds so you can take another screenshot. Esc also works independently of the selector interface." },
      { title: "Capture reliability", text: "Klipno now handles failures when starting screenshot workers and notification timers, and records additional diagnostic information to help investigate capture problems." },
    ],
  },
  {
    version: "0.13.0",
    date: "2026-12-21",
    headline: "Capture an area in one drag and bring screenshots into your edits",
    notes: [
      { title: "Faster captures", text: "Choose fullscreen or area capture and set a delay from the camera menu. Release the mouse to save an area, or press Esc to cancel. The camera flashes when your screenshot is saved." },
      { title: "Quick actions", text: "After an area capture, choose Edit, Copy or Show in app from the notification. Desktop notifications also work while Klipno is minimized." },
      { title: "More editing tools", text: "Crop with aspect ratios, guides and snapping. Blur or pixelate a region, adjust contrast, hue and saturation, or undo and redo changes." },
      { title: "Screenshots on the timeline", text: "Open Screenshots in the Edit tab. Drag a capture onto the timeline or double-click it to edit the image." },
      { title: "Zoom and rename", text: "Scroll to zoom and drag with the middle mouse button to pan in the viewer and editor. Click a screenshot name or press F2 to rename it in the gallery." },
      { title: "Custom shutter sounds", text: "Under Settings → Screenshots, enable Shutter sound to preview five presets or import and trim your own sound. Set its volume independently of clip sounds." },
    ],
  },
  {
    version: "0.12.0",
    date: "2026-12-21",
    headline: "Capture part of your screen, edit screenshots and organize your gallery",
    notes: [
      { title: "Area capture", text: "Press Alt+F6 and drag to capture part of your screen. You can remember your last selection or use Alt+F7 for a fullscreen screenshot." },
      { title: "Screenshot editor", text: "Crop a screenshot, adjust brightness, draw colored outlines or cover sensitive details with a solid black rectangle. Undo changes and save a copy or replace the original." },
      { title: "Screenshot settings", text: "Open Settings → Screenshots to customize hotkeys, set a capture delay of up to 60 seconds, choose PNG, JPEG or WebP, and select your save folder. You can also copy captures to the clipboard or open them directly in the viewer or editor." },
      { title: "Organize your gallery", text: "Mark screenshots as favorites, rename them, or select multiple captures to copy or delete together." },
    ],
  },
  {
    version: "0.11.0",
    date: "2026-12-21",
    headline: "Capture screenshots and browse them in your Library",
    notes: [
      { title: "Take a screenshot", text: "Press Alt+F7 or click the camera in the top bar to save a PNG of your current game or selected desktop display. You can change or clear the shortcut in Settings → General." },
      { title: "Screenshot gallery", text: "Open Library → Screenshots to see your newest captures first, with dates and file sizes. New screenshots appear automatically." },
      { title: "Browse at full size", text: "Click a thumbnail to open the viewer. Use the left and right arrow keys to browse, Escape to close, or Show in folder to find the PNG in File Explorer." },
      { title: "Steadier recording", text: "Klipno now uses each frame's capture time to keep video in sync with audio when processing briefly slows down." },
    ],
  },
  {
    version: "0.10.1",
    date: "2026-12-01",
    headline: "Auto-edit fixes, a step-by-step Auto-edit, and easier clip picking in the editor",
    notes: [
      { title: "Auto-edit without music", text: "Auto-edit with \"No music\" no longer gets stuck forever." },
      { title: "Keep or replace your edit", text: "With an edit already open, Generate now asks whether to save it and start a new edit, replace it, or cancel. Before, the question opened hidden behind Auto-edit, so nothing seemed to happen." },
      { title: "Step by step", text: "Auto-edit walks you through Clips, Music and Style one step at a time, with a summary before you Generate. Clips show as thumbnails, with search, a game filter and Select all, and it stays smooth with thousands of clips. Import a song or add a music folder right from the Music step." },
      { title: "Waveforms you can read", text: "Sounds on the timeline now show their real waveform, so you can see the beats, and loud songs no longer look like one solid block in the sounds list." },
      { title: "Add clips from the Library", text: "Select clips in the Library and click Add to edit to put them at the end of your timeline, oldest first." },
      { title: "Watch before you add", text: "In the editor's media panel, click ▶ or double-click a clip to watch it in the same viewer as the Library, then add it at the playhead. A game filter helps you find the right clips." },
    ],
  },
  {
    version: "0.10.0",
    date: "2026-12-01",
    headline: "Auto-edit finds the action from how hard you're playing",
    notes: [
      { title: "Key & mouse activity", text: "Klipno now notes how fast you press keys, click and scroll while recording (only when, never which keys) and saves it inside each clip. Auto-edit uses it with the sound to find each clip's best moment, and quick edit shows it as a soft curve under the timeline: hover it to see your APM." },
      { title: "Quality you can count on", text: "Quality presets are now fixed bitrates, so every clip at a preset comes out the same. They scale with your resolution and frame rate, a new Potato preset suits slow PCs, and Ultra stops at movie quality. Need more? Set your own bitrate under Settings → Video → Advanced." },
      { title: "More resolutions", text: "Record at 4K, 2K, 1080p, 720p, 480p, 360p, 240p or 144p. Picking your screen's own resolution no longer spends CPU scaling it." },
      { title: "Audio quality", text: "Choose your clips' sound quality in Settings → Audio, from 320 kbps down to 8 kbps. The Audio page is reordered with your mic first, and mic effects (noise removal, noise gate, rumble cut) sit behind one switch." },
      { title: "Quick edit", text: "Quick edit opens over your Library, has the same play bar as the viewer, and saves in the background so you can keep going. Saves are up to twice as fast, and trimmed clips no longer drift out of sync or freeze at the start and end. More edits is simpler and adds frame rate, fade in & out, mirror, more resolutions, and picking the game or mic track." },
      { title: "Recording menu", text: "Change the clip length, switch displays in Desktop mode, or hold to ignore an app that isn't a game, right from the Recording menu in the top bar." },
      { title: "Ignore apps", text: "Ignore anything that isn't a game and Klipno never records it, even when it runs again. Manage them in Settings → Games → Ignored apps." },
      { title: "A new Home", text: "Home shows what's recording and how much is ready to clip, keeps patch notes to one line, and picks out today's most intense clip from your key & mouse activity." },
      { title: "A calmer look", text: "A cleaner top bar, a Save clip button that snips when you clip, smoother menus, and redesigned notifications for saves, edits and imports." },
    ],
  },
  {
    version: "0.9.2",
    date: "2026-11-26",
    headline: "A storage limit that never deletes clips unless you ask",
    notes: [
      { title: "Storage limit", text: "Set a size limit for your clips folder in Settings → Storage. When your clips reach it, Klipno stops saving new ones and tells you, so you can remove clips yourself in the Library." },
      { title: "Automatic cleanup is optional", text: "Turn on \"Remove old clips automatically\" to make room by moving the oldest clips to the Recycle Bin instead. Favorites are never removed, and Klipno asks first before saving limits that would remove clips right away. If you had a limit before, cleanup stays on." },
      { title: "Linked folders in Settings", text: "Settings → Storage always lists the folders you keep in place, with a button to add one and an ✕ to remove one from the Library (the clips stay where they are)." },
      { title: "Settings tidied up", text: "Notifications & sound now live under Audio, and \"Separate audio tracks\" sits with the microphone settings." },
      { title: "Patch notes", text: "After you close the patch notes on Home, a small card stays so you can open them again. The full patch notes window now fits in the app window." },
    ],
  },
  {
    version: "0.9.1",
    date: "2026-11-26",
    headline: "Safer clip imports, and a way to keep clips where they are",
    notes: [
      { title: "Confirm before importing", text: "Importing now asks first and shows exactly what will happen: where the clips come from and go to, how many there are, how big they are, which folders they go into and how much space they'll use." },
      { title: "Import in the background", text: "Keep using Klipno while clips import: progress shows in the top bar and imported clips appear in the Library as they arrive. Automatic cleanup waits until the import is done." },
      { title: "Stop an import", text: "Stop an import any time from the top bar. It stops safely: the clip being copied is discarded and its original stays where it was, so no clip is ever left half-copied. Quitting or updating Klipno mid-import stops it the same safe way." },
      { title: "Enough space first", text: "Before importing, Klipno checks there's room on the drive (keeping 2 GB free for recording) and won't start if the clips don't fit. If the drive fills up during an import, it stops cleanly instead of failing on every clip." },
      { title: "Keep in place", text: "A new import option shows another app's clips in your Library right where they are: nothing is copied or moved, and automatic cleanup never deletes them. Remove the folder any time from Settings → Storage." },
      { title: "Edits of those clips", text: "Editing a clip from a linked folder saves the result in your Klipno folder, and the other app's file is never overwritten." },
      { title: "Faster with big libraries", text: "The Library and the editor's media panel draw clips as you scroll instead of all at once, thumbnails load only when they come into view, and only a few are made at a time, so libraries with thousands of clips stay quick." },
      { title: "Check before importing", text: "Each folder in the import window has an Open folder button, so you can make sure it's the right one." },
    ],
  },
  {
    version: "0.9.0",
    date: "2026-11-26",
    headline: "Klipno in Spanish, Japanese, Korean and Thai",
    notes: [
      { title: "Languages", text: "Klipno now speaks Español, 日本語, 한국어 and ไทย. It follows Windows by default; pick a language in Settings → General or on the welcome screen." },
      { title: "Updates", text: "Fixed updates that closed Klipno but left the old version installed." },
      { title: "Microphone", text: "A mic that stops sending sound (unplugged, reset, or muted by Windows) is reopened by itself, so clips don't end up with a silent mic." },
    ],
  },
  {
    version: "0.8.1",
    date: "2026-11-26",
    headline: "Push to talk and toggle fixes, and a mic test that tries your keys",
    notes: [
      { title: "Push to talk and toggle", text: "Middle-click keys now work. Push to talk and toggle keys are checked and logged more closely, to help track down keys that don't respond." },
      { title: "Mic test", text: "Test push to talk and toggle in the mic test: the chip shows when your key lets the mic through, and a take plays back with your key presses applied." },
      { title: "Home", text: "Removed the update card from Home. Update checks live in Settings → About." },
    ],
  },
  {
    version: "0.8.0",
    date: "2026-11-26",
    headline: "Update checks, a cleaner microphone, text clips and easier imports",
    notes: [
      { title: "Updates", text: "Klipno checks for new versions when it starts and offers to update in one click. Check any time from Settings → About." },
      { title: "Microphone", text: "Noise removal (RNNoise) and a noise gate, plus a mic test with a live level meter and a playback of your settings." },
      { title: "Mic keys", text: "Record your mic only while you hold a key (push-to-talk), or press one to mute and unmute it." },
      { title: "Text clips", text: "Add titles and captions to edits, with any installed font." },
      { title: "Import clips", text: "Bring clips over from Medal, OBS, NVIDIA or any folder into the Library." },
    ],
  },
  {
    version: "0.7.0",
    date: "2026-11-24",
    headline: "A video editor, beat-synced montages, a new Home and themes",
    notes: [
      { title: "Video editor", text: "New Edit tab: put clips on a timeline, trim and split them, pick transitions, add music and a title card, then export." },
      { title: "Auto montage", text: "Let Klipno edit for you: the best moment of each clip, cut on the beat of the music, ready to tweak on the timeline." },
      { title: "Your music", text: "Add your own songs (MP3, OGG, WAV, FLAC, M4A) to edits; Auto montage cuts on their beat." },
      { title: "Home", text: "Today's clips at a glance, your favorites, your stats, and what's new after each update." },
      { title: "Favorites", text: "Star clips from the Library or the viewer. Starred clips are never removed by automatic cleanup." },
      { title: "Stats", text: "Clips per day, top games, when you clip, footage time and your day streak." },
      { title: "14 themes + your own", text: "Settings → Appearance: presets for every taste, any accent color, and custom themes you can edit color by color." },
      { title: "New installer", text: "A Klipno-styled setup with install location and shortcut options. FFmpeg is included, so there's nothing else to install." },
      { title: "Welcome setup", text: "New users pick a theme, hotkey, clip length and clip folder in about 30 seconds." },
      { title: "Clip sounds", text: "Five distinct built-in sounds, and add your own MP3/OGG/WAV/FLAC: trim any part of it on its waveform." },
      { title: "Add games from what's running", text: "Settings → Games → Add game lists running apps, so you don't have to hunt for the .exe. Rename games from the list." },
      { title: "Library", text: "Search by game, right-click menu, card sizes, sticky day headings and cleaner titles. Clips open instantly." },
      { title: "Editor", text: "Compress to fit any size (10–100 MB), and you can see when there are unsaved changes." },
      { title: "Fewer false recordings", text: "Launchers, installers, browsers and tray apps no longer start recording." },
      { title: "Any clip length", text: "Type any length from 5 seconds to 10 minutes, next to the presets." },
    ],
  },
];

/** a > b for dotted versions ("0.10.0" > "0.9.2"); an empty b means "nothing seen yet". */
export function newer(a: string, b: string): boolean {
  if (!b) return true;
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}
