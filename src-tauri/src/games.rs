//! Deciding whether the foreground app is a game, and the user's game list.
//!
//! No online database: a window counts as a game if the user listed it, if it
//! lives in a known game-library folder, or if it runs fullscreen (and isn't a
//! browser / media player). Everything detected is remembered in `games.json`
//! so the user can switch false positives off.

use crate::winutil::Foreground;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Game {
    /// Lower-case executable file name; the identity of the game.
    pub exe: String,
    pub name: String,
    pub path: String,
    pub enabled: bool,
    /// Added by hand rather than auto-detected.
    pub manual: bool,
    pub last_seen: u64,
}

/// Folders that (almost) only contain games.
const GAME_DIRS: [&str; 7] = [
    r"\steamapps\common\",
    r"\epic games\",
    r"\riot games\",
    r"\gog galaxy\games\",
    r"\gog games\",
    r"\xboxgames\",
    r"\ea games\",
];

/// Launchers, overlays and helpers that live in game folders or run fullscreen.
const NOT_GAMES: [&str; 46] = [
    // launchers / stores
    "steam.exe", "steamwebhelper.exe", "epicgameslauncher.exe", "epicwebhelper.exe", "riotclientservices.exe",
    "riotclientux.exe", "riotclientuxrender.exe", "battle.net.exe", "galaxyclient.exe", "eadesktop.exe",
    "upc.exe", "ubisoftconnect.exe", "xboxpcapp.exe", "gamebar.exe", "crashreportclient.exe",
    "unitycrashhandler64.exe",
    // browsers
    "chrome.exe", "msedge.exe", "firefox.exe", "opera.exe", "opera_gx.exe", "brave.exe", "vivaldi.exe", "arc.exe",
    // media / productivity
    "vlc.exe", "mpc-hc64.exe", "mpc-be64.exe", "potplayermini64.exe", "mpv.exe", "spotify.exe", "netflix.exe",
    "powerpnt.exe", "teams.exe", "ms-teams.exe", "zoom.exe", "obs64.exe", "discord.exe",
    // shell / terminals
    "explorer.exe", "applicationframehost.exe", "lockapp.exe", "powershell.exe", "pwsh.exe", "cmd.exe",
    "windowsterminal.exe", "conhost.exe", "openconsole.exe",
];

pub struct GameList {
    path: PathBuf,
    pub games: Vec<Game>,
}

impl GameList {
    pub fn load(path: PathBuf) -> Self {
        let games = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { path, games }
    }

    pub fn save(&self) {
        if let Some(d) = self.path.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let _ = std::fs::write(&self.path, serde_json::to_vec_pretty(&self.games).unwrap_or_default());
    }

    pub fn get(&self, exe: &str) -> Option<&Game> {
        self.games.iter().find(|g| g.exe == exe)
    }

    /// Returns the display name if `fg` should be recorded as a game.
    /// Newly detected games are added to the list.
    pub fn classify(&mut self, fg: &Foreground) -> Option<String> {
        if let Some(g) = self.get(&fg.exe) {
            return g.enabled.then(|| g.name.clone());
        }
        if !looks_like_game(fg) {
            return None;
        }
        let lower = fg.exe_path.to_lowercase();
        let in_game_dir = GAME_DIRS.iter().any(|d| lower.contains(d));
        if !in_game_dir && !fg.fullscreen {
            return None;
        }
        let name = display_name(fg);
        self.games.push(Game {
            exe: fg.exe.clone(),
            name: name.clone(),
            path: fg.exe_path.clone(),
            enabled: true,
            manual: false,
            last_seen: now(),
        });
        self.save();
        Some(name)
    }

    pub fn touch(&mut self, exe: &str) {
        if let Some(g) = self.games.iter_mut().find(|g| g.exe == exe) {
            g.last_seen = now();
            self.save();
        }
    }

    pub fn add_manual(&mut self, path: &Path) -> Option<Game> {
        let exe = path.file_name()?.to_string_lossy().to_lowercase();
        let name = crate::clips::sanitize_name(&path.file_stem()?.to_string_lossy());
        self.games.retain(|g| g.exe != exe);
        let g = Game { exe, name, path: path.to_string_lossy().into(), enabled: true, manual: true, last_seen: 0 };
        self.games.push(g.clone());
        self.save();
        Some(g)
    }

    pub fn update(&mut self, exe: &str, enabled: Option<bool>, name: Option<String>) {
        if let Some(g) = self.games.iter_mut().find(|g| g.exe == exe) {
            if let Some(e) = enabled {
                g.enabled = e;
            }
            if let Some(n) = name.map(|n| crate::clips::sanitize_name(&n)).filter(|n| !n.is_empty()) {
                g.name = n;
            }
        }
        self.save();
    }

    pub fn remove(&mut self, exe: &str) {
        self.games.retain(|g| g.exe != exe);
        self.save();
    }
}

/// Exe-name fragments of installers, launchers, updaters and tray helpers.
const NOT_GAME_WORDS: [&str; 13] = [
    "setup", "install", "unins", "launcher", "updat", "patch", "redist", "bootstrap", "crash", "report",
    "helper", "tray", "service",
];

/// Rules out apps that are never games, before the folder / fullscreen checks.
fn looks_like_game(fg: &Foreground) -> bool {
    let path = fg.exe_path.to_lowercase();
    !NOT_GAMES.contains(&fg.exe.as_str())
        && !NOT_GAME_WORDS.iter().any(|w| fg.exe.contains(w))
        // Chromium/Electron (browsers, launchers, chat apps) and Firefox windows.
        && !fg.class.starts_with("Chrome_WidgetWin")
        && fg.class != "MozillaWindowClass"
        // Installers unpack into Temp or run straight from Downloads.
        && !path.contains(r"\temp\")
        && !path.contains(r"\downloads\")
}

fn display_name(fg: &Foreground) -> String {
    let title = crate::clips::sanitize_name(&fg.title);
    if !title.is_empty() && title.len() <= 40 {
        return title;
    }
    let stem = Path::new(&fg.exe).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    // "VALORANT-Win64-Shipping" -> "VALORANT"
    let stem = stem.split("-Win64").next().unwrap_or(&stem).split("_x64").next().unwrap_or(&stem).to_string();
    crate::clips::sanitize_name(&stem)
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fg(path: &str, class: &str) -> Foreground {
        let exe = Path::new(path).file_name().unwrap().to_string_lossy().to_lowercase();
        Foreground { hwnd: 0, pid: 1, exe_path: path.into(), exe, title: String::new(), fullscreen: true, monitor: 0, class: class.into() }
    }

    #[test]
    fn filters_non_games() {
        assert!(looks_like_game(&fg(r"G:\SteamLibrary\steamapps\common\Guild Wars 2\Gw2-64.exe", "ArenaNet_Gr_Window_Class")));
        assert!(looks_like_game(&fg(r"C:\Users\A\AppData\Local\Roblox\Versions\v\RobloxPlayerBeta.exe", "WINDOWSCLIENT")));
        assert!(!looks_like_game(&fg(r"G:\SteamLibrary\steamapps\common\Zenimax Online\setup.exe", "X")));
        assert!(!looks_like_game(&fg(r"C:\Users\A\AppData\Local\Temp\7zS\Launcher\Bethesda.net_Launcher.exe", "X")));
        assert!(!looks_like_game(&fg(r"C:\Users\A\AppData\Local\Programs\Coffee\Coffee.exe", "Chrome_WidgetWin_1")));
        assert!(!looks_like_game(&fg(r"C:\Users\A\Downloads\Thing.exe", "X")));
    }

    #[test]
    fn ignored_apps_stay_ignored() {
        let dir = std::env::temp_dir().join("klipno_games_ignore_test");
        let _ = std::fs::remove_dir_all(&dir);
        let mut list = GameList::load(dir.join("games.json"));
        let gw2 = fg(r"G:\SteamLibrary\steamapps\common\Guild Wars 2\Gw2-64.exe", "ArenaNet_Gr_Window_Class");
        assert!(list.classify(&gw2).is_some(), "detected and recorded");
        list.update("gw2-64.exe", Some(false), None);
        // Relaunched, even after Klipno restarts: not recorded, and not re-added as a new game.
        let mut list = GameList::load(dir.join("games.json"));
        assert_eq!(list.classify(&gw2), None);
        assert_eq!(list.games.len(), 1);
        // "Record again" undoes it.
        list.update("gw2-64.exe", Some(true), None);
        assert!(list.classify(&gw2).is_some());
    }
}
