import { type ReactNode, useState } from "react";

/** One titled part of Settings. */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="settings-section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

/** Save a change and say how it went; `quiet` says only what went wrong, for sections that say what they did themselves. */
export function useSave(options: { quiet?: boolean } = {}) {
  const [state, setState] = useState<{ busy: boolean; error: string | null; saved: boolean }>({ busy: false, error: null, saved: false });
  const save = async (work: () => Promise<unknown>) => {
    setState({ busy: true, error: null, saved: false });
    try {
      await work();
      setState({ busy: false, error: null, saved: true });
    } catch (e) {
      setState({ busy: false, error: e instanceof Error ? e.message : String(e), saved: false });
    }
  };
  const feedback = state.error ? <p className="setup-error" role="alert">{state.error}</p> : state.saved && !options.quiet ? <p className="settings-saved">Saved.</p> : null;
  return { busy: state.busy, save, feedback };
}
