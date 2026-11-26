import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errText, fileUrl, fmtTime, MicLevels, MicParams } from "../lib/api";
import { Icon } from "./Icon";
import { t } from "../lib/i18n";

const MIN_DB = -70;
const pct = (db: number) => `${Math.max(0, Math.min(1, (db - MIN_DB) / -MIN_DB)) * 100}%`;
/** The longest test take (the backend stops keeping audio after this). */
const MAX_SECS = 300;

/** The keybind chip's text: what the key does, and whether it lets the mic through right now. */
function bindChip(mode: "push" | "toggle", keyCount: number, open: boolean): string {
  if (keyCount === 0) return t("Add a key above to test it");
  if (mode === "push") return open ? t("Key held: you're being recorded") : t("Key released: mic is muted");
  return open ? t("Mic on (toggle)") : t("Mic muted (toggle)");
}

interface Props {
  device: string;
  params: MicParams;
  /** The mic keybind mode on screen ("always" | "push" | "toggle") and its keys. */
  mode: "always" | "push" | "toggle";
  keys: string[];
  /** The mic settings on screen differ from the saved ones (which recordings use). */
  unsaved?: boolean;
  onThreshold: (db: number) => void;
}

/**
 * Live mic meter, plus a test recording of any length. Playing it runs the recording through
 * the exact chain the recorder uses, with the settings on screen right now (even unsaved), so
 * you can change them and play the same take again to hear the difference. Push-to-talk and
 * toggle keys are live too: press them while testing and the take records what they let through.
 */
export function MicTester({ device, params, mode, keys, unsaved, onThreshold }: Props) {
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [levels, setLevels] = useState<MicLevels | null>(null);
  const [peak, setPeak] = useState(MIN_DB);
  /** Seconds recorded so far, while recording. */
  const [recording, setRecording] = useState<number | null>(null);
  /** The last take's length. */
  const [take, setTake] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  /** The settings the playing audio was made with (to say when they've changed since). */
  const [heard, setHeard] = useState<string | null>(null);
  const player = useRef<HTMLAudioElement>(null);
  const timer = useRef(0);
  const meterRef = useRef<HTMLDivElement>(null);
  const draggingThreshold = useRef(false);

  // Meter events, with a slowly falling peak marker.
  useEffect(() => {
    const un = listen<MicLevels>("mic-level", (e) => {
      setLevels(e.payload);
      setPeak((p) => Math.max(e.payload.levelDb, p - 1.2));
    });
    return () => void un.then((f) => f());
  }, []);

  // Stop the test when leaving Settings.
  useEffect(() => () => void api.micTestStop(), []);

  // Push slider/toggle changes into the running test (compare by value; the parent
  // builds a fresh params object on every render).
  const paramsKey = JSON.stringify(params);
  useEffect(() => {
    if (running) api.micTestUpdate(JSON.parse(paramsKey));
  }, [running, paramsKey]);

  // The keybind mode and keys on screen, so push-to-talk / toggle can be tested before saving.
  // Empty key slots (still being added) are ignored.
  const bindKeys = keys.filter((k) => k.trim() !== "");
  const bindKey = JSON.stringify({ mode, keys: bindKeys });
  useEffect(() => {
    if (running) api.micTestBinds(mode, bindKeys);
  }, [running, bindKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Changing the device restarts the test on the new one.
  const deviceRef = useRef(device);
  useEffect(() => {
    if (running && deviceRef.current !== device) start();
    deviceRef.current = device;
  }, [device]); // eslint-disable-line react-hooks/exhaustive-deps

  const start = async () => {
    setError(null);
    try {
      await api.micTestStart(device, params, mode, bindKeys);
      setRunning(true);
    } catch (e) {
      setError(errText(e));
      setRunning(false);
    }
  };

  const stop = async () => {
    await api.micTestStop();
    setRunning(false);
    setLevels(null);
    setPeak(MIN_DB);
  };

  const stopPlaying = () => {
    player.current?.pause();
    setPlaying(false);
  };
  const record = async () => {
    stopPlaying();
    setError(null);
    try {
      await api.micTestRecordStart();
      const t0 = performance.now();
      setRecording(0);
      timer.current = window.setInterval(() => {
        const s = (performance.now() - t0) / 1000;
        setRecording(s);
        if (s >= MAX_SECS) stopRecording();
      }, 200);
    } catch (e) {
      setError(errText(e));
    }
  };
  const stopRecording = async () => {
    window.clearInterval(timer.current);
    setRecording(null);
    try {
      setTake(await api.micTestRecordStop());
      setHeard(null);
    } catch (e) {
      setError(errText(e));
    }
  };
  useEffect(() => () => window.clearInterval(timer.current), []);
  /** Plays the take with the settings on screen now. */
  const play = async () => {
    if (playing) return stopPlaying();
    try {
      const file = await api.micTestRender(params);
      const a = player.current!;
      a.src = fileUrl(file);
      await a.play();
      setPlaying(true);
      setHeard(paramsKey);
    } catch (e) {
      setError(errText(e));
    }
  };

  const thresholdFromPointer = (clientX: number) => {
    const r = meterRef.current!.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    onThreshold(Math.round(MIN_DB + f * -MIN_DB));
  };

  const gateOpen = levels?.gateOpen ?? false;
  const bindOpen = levels?.bindOpen ?? true;
  return (
    <div className="mictest">
      <div className="mictest-head">
        <div>
          <strong>{t("Microphone test")}</strong>
          <small>
            {running
              ? [
                  params.gate ? t("Talk normally, then stay quiet. Drag the red line just above the level you get when you're silent.") : t("Talk normally to check your level."),
                  mode === "push" ? t("Hold your key to talk, and release it to mute.") : mode === "toggle" ? t("Press your key to mute or unmute.") : "",
                ]
                  .filter(Boolean)
                  .join(" ")
              : t("Hear exactly what Klipno will record, using the settings above (even unsaved ones).")}
          </small>
        </div>
        <div className="spacer" />
        {running ? (
          <button className="btn ghost" onClick={stop}><Icon name="x" /> {t("Stop test")}</button>
        ) : (
          <button className="btn primary" onClick={start}><Icon name="volume" /> {t("Start test")}</button>
        )}
      </div>

      {error && <div className="mictest-error"><Icon name="alert" /> {error}</div>}
      {unsaved && (
        <div className="mictest-error">
          <Icon name="alert" /> {t("This test uses your changes, but recordings still use the saved settings. Click Save changes so your clips record the mic like this.")}
        </div>
      )}

      {running && (
        <>
          <div
            ref={meterRef}
            className={`meter ${params.gate ? "has-gate" : ""}`}
            onPointerDown={(e) => {
              if (!params.gate) return;
              draggingThreshold.current = true;
              meterRef.current!.setPointerCapture(e.pointerId);
              thresholdFromPointer(e.clientX);
            }}
            onPointerMove={(e) => draggingThreshold.current && thresholdFromPointer(e.clientX)}
            onPointerUp={() => (draggingThreshold.current = false)}
            title={params.gate ? t("Drag to set the gate threshold") : undefined}
          >
            <div className="meter-input" style={{ width: pct(levels?.inputDb ?? MIN_DB) }} />
            <div className={`meter-level ${gateOpen ? "open" : ""}`} style={{ width: pct(levels?.levelDb ?? MIN_DB) }} />
            <div className="meter-peak" style={{ left: pct(peak) }} />
            {params.gate && (
              <div className="meter-threshold" style={{ left: pct(params.gateThresholdDb) }}>
                <span>{params.gateThresholdDb} dB</span>
              </div>
            )}
          </div>
          <div className="meter-scale">
            {[-60, -50, -40, -30, -20, -10, 0].map((d) => (
              <span key={d} style={{ left: pct(d) }}>{d}</span>
            ))}
          </div>

          <div className="mictest-status">
            {mode !== "always" && (
              <span className={`gate-chip ${bindOpen ? "open" : ""}`}>
                <span className="dot" />
                {bindChip(mode, bindKeys.length, bindOpen)}
              </span>
            )}
            <span className={`gate-chip ${gateOpen ? "open" : ""}`}>
              <span className="dot" />
              {params.gate ? (gateOpen ? t("Gate open: you're being recorded") : t("Gate closed: mic is silent")) : t("Gate off: everything is recorded")}
            </span>
            <span className="muted small">
              {t("Mic {input} dB · after cleanup {output} dB", { input: levels ? Math.round(levels.inputDb) : "–", output: levels ? Math.round(levels.levelDb) : "–" })}
            </span>
          </div>

          <div className="mictest-sample">
            <audio ref={player} onEnded={() => setPlaying(false)} onTimeUpdate={(e) => setProgress(e.currentTarget.duration ? e.currentTarget.currentTime / e.currentTarget.duration : 0)} />
            {recording !== null ? (
              <button className="btn danger-outline" onClick={stopRecording}>
                <span className="rec-dot on" /> {t("Stop recording")} · {fmtTime(recording)}
              </button>
            ) : (
              <button className="btn ghost" onClick={record} title={t("Record as long as you like (up to 5 minutes), then play it back with your settings")}>
                <span className="rec-dot" /> {take ? t("Record again") : t("Record a test")}
              </button>
            )}
            {take !== null && recording === null && (
              <div className="take">
                <button className="btn primary small" onClick={play}>
                  <Icon name={playing ? "pause" : "play"} size={14} /> {playing ? t("Stop") : t("Play it back")}
                </button>
                <div className="take-bar"><i style={{ width: `${(playing ? progress : 0) * 100}%` }} /></div>
                <span className="muted small">{fmtTime(take)}</span>
              </div>
            )}
            {take !== null && recording === null && (
              <small className="muted">
                {heard && heard !== paramsKey ? t("Settings changed: play it again to hear the difference.") : t("You hear it the way your clips will sound. Change the settings above and play the same take again to compare.")}
              </small>
            )}
          </div>
        </>
      )}
    </div>
  );
}
