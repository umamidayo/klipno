import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, ImportResult } from "./api";
import { t } from "./i18n";
import type { Toast } from "../components/Toasts";

/** The background clip import, shared by the import window and the title bar. */
type State = { progress: [number, number] | null; stopping: boolean };
let state: State = { progress: null, stopping: false };
const subs = new Set<() => void>();
const set = (s: Partial<State>) => {
  state = { ...state, ...s };
  subs.forEach((f) => f());
};

export const useImport = () =>
  useSyncExternalStore(
    (cb) => (subs.add(cb), () => void subs.delete(cb)),
    () => state,
  );

/** Follows imports for the whole app (also one already running after a reload). Returns the unsubscribe. */
export function watchImports(onDone: (r: ImportResult) => void) {
  api.importStatus().then((p) => p && set({ progress: p }), () => {});
  const un = [
    listen<[number, number]>("import-progress", (e) => set({ progress: e.payload })),
    listen<ImportResult>("import-finished", (e) => {
      set({ progress: null, stopping: false });
      onDone(e.payload);
    }),
  ];
  return () => un.forEach((p) => p.then((f) => f()));
}

/** Starts an import in the background; rejects if it can't start (not enough space, one already running). */
export function startImport(source: string, copy: boolean) {
  set({ progress: [0, 0], stopping: false });
  return api.importClips(source, copy).then(
    () => {},
    (e) => {
      set({ progress: null, stopping: false });
      throw e;
    },
  );
}

export function stopImport() {
  set({ stopping: true });
  api.cancelImport();
}

/** The toast for a finished import. */
export function importToast(r: ImportResult): Omit<Toast, "id"> {
  const done = r.imported === 1 ? t("Imported 1 clip") : t("Imported {n} clips", { n: r.imported });
  const untouched = t("The other {n} weren't touched.", { n: r.left });
  if (r.stopped === "cancelled") return { kind: "info", title: t("Import stopped"), body: `${done}. ${untouched}` };
  if (r.stopped === "space") return { kind: "error", title: t("The drive is almost full"), body: `${done}. ${untouched} ${t("Free up space and import again.")}` };
  if (r.failed.length) return { kind: "error", title: t("Imported {n}, {failed} failed", { n: r.imported, failed: r.failed.length }), body: r.failed.slice(0, 3).join("\n") };
  return { kind: "success", title: done };
}
