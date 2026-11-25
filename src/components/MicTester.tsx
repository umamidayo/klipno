import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errText, fileUrl, MicLevels, MicParams } from "../lib/api";
import { Icon } from "./Icon";

const MIN_DB = -70;
const pct = (db: number) => `${Math.max(0, Math.min(1, (db - MIN_DB) / -MIN_DB)) * 100}%`;
const SAMPLE_SECS = 5;

interface Props {
  device: string;
  params: MicParams;
  onThreshold: (db: number) => void;
}

/**
 * Live mic meter + A/B sample recorder. Uses the exact processing chain the recorder uses,
 * with the (possibly unsaved) settings on screen, so what you hear here is what clips get.
 */
export function MicTester({ device, params, onThreshold }: Props) {
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [levels, setLevels] = useState<MicLevels | null>(null);
  const [peak, setPeak] = useState(MIN_DB);
  const [recording, setRecording] = useState<number | null>(null);
  const [sample, setSample] = useState<{ original: string; processed: string } | null>(null);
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

  // Changing the device restarts the test on the new one.
  const deviceRef = useRef(device);
  useEffect(() => {
    if (running && deviceRef.current !== device) start();
    deviceRef.current = device;
  }, [device]); // eslint-disable-line react-hooks/exhaustive-deps

  const start = async () => {
    setError(null);
    try {
      await api.micTestStart(device, params);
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

  const record = async () => {
    setSample(null);
    setRecording(SAMPLE_SECS);
    const t = window.setInterval(() => setRecording((r) => (r && r > 1 ? r - 1 : r)), 1000);
    try {
      setSample(await api.micTestRecord(SAMPLE_SECS));
    } catch (e) {
      setError(errText(e));
    } finally {
      window.clearInterval(t);
      setRecording(null);
    }
  };

  const thresholdFromPointer = (clientX: number) => {
    const r = meterRef.current!.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    onThreshold(Math.round(MIN_DB + f * -MIN_DB));
  };

  const gateOpen = levels?.gateOpen ?? false;
  return (
    <div className="mictest">
      <div className="mictest-head">
        <div>
          <strong>Microphone test</strong>
          <small>
            {running
              ? params.gate
                ? "Talk normally, then stay quiet. Drag the red line just above the level you get when you're silent."
                : "Talk normally to check your level."
              : "Hear exactly what Klipno will record, using the settings above (even unsaved ones)."}
          </small>
        </div>
        <div className="spacer" />
        {running ? (
          <button className="btn ghost" onClick={stop}><Icon name="x" /> Stop test</button>
        ) : (
          <button className="btn primary" onClick={start}><Icon name="volume" /> Start test</button>
        )}
      </div>

      {error && <div className="mictest-error"><Icon name="alert" /> {error}</div>}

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
            title={params.gate ? "Drag to set the gate threshold" : undefined}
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
            <span className={`gate-chip ${gateOpen ? "open" : ""}`}>
              <span className="dot" />
              {params.gate ? (gateOpen ? "Gate open: you're being recorded" : "Gate closed: mic is silent") : "Gate off: everything is recorded"}
            </span>
            <span className="muted small">
              Mic {levels ? Math.round(levels.inputDb) : "–"} dB · after cleanup {levels ? Math.round(levels.levelDb) : "–"} dB
            </span>
          </div>

          <div className="mictest-sample">
            <button className="btn ghost" onClick={record} disabled={recording !== null}>
              <span className={`rec-dot ${recording !== null ? "on" : ""}`} />
              {recording !== null ? `Recording… ${recording}s` : `Record a ${SAMPLE_SECS}s sample`}
            </button>
            {sample && (
              <div className="ab">
                <label>
                  <span>Original</span>
                  <audio controls src={fileUrl(sample.original)} />
                </label>
                <label>
                  <span>Processed</span>
                  <audio controls autoPlay src={fileUrl(sample.processed)} />
                </label>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
