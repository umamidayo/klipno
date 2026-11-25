import { usePlaybackVolume } from "../lib/volume";
import { Icon } from "./Icon";

export function VolumeControl() {
  const { volume, muted, setVolume, toggleMute } = usePlaybackVolume();
  const shown = muted ? 0 : volume;
  return (
    <div className="volume-control">
      <button className="icon-btn" onClick={toggleMute} title={muted ? "Unmute (M)" : "Mute (M)"}>
        <Icon name={shown === 0 ? "mute" : "volume"} />
      </button>
      <input
        type="range"
        min={0}
        max={1}
        step={0.01}
        value={shown}
        onChange={(e) => setVolume(+e.target.value)}
        style={{ "--fill": `${shown * 100}%` } as React.CSSProperties}
        aria-label="Volume"
      />
    </div>
  );
}
