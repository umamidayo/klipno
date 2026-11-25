import { useCallback, useEffect, useState } from "react";

// Playback volume shared by the player and editor, remembered between sessions.
const KEY = "klipno.volume";
const listeners = new Set<(v: { volume: number; muted: boolean }) => void>();

function read(): { volume: number; muted: boolean } {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "");
    if (typeof v.volume === "number") return { volume: Math.min(1, Math.max(0, v.volume)), muted: !!v.muted };
  } catch {
    /* defaults */
  }
  return { volume: 0.8, muted: false };
}

export function usePlaybackVolume() {
  const [state, setState] = useState(read);
  useEffect(() => {
    listeners.add(setState);
    return () => void listeners.delete(setState);
  }, []);
  const update = useCallback((patch: Partial<{ volume: number; muted: boolean }>) => {
    const next = { ...read(), ...patch };
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      /* storage unavailable */
    }
    listeners.forEach((l) => l(next));
  }, []);
  return { ...state, setVolume: (v: number) => update({ volume: v, muted: v === 0 }), toggleMute: () => update({ muted: !read().muted }) };
}
