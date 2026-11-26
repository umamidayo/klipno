import { Component, type ReactNode } from "react";
import { Icon } from "./Icon";
import { t } from "../lib/i18n";

/** Keeps one broken page from blanking the whole app: shows the error and a way back. */
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: unknown }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prev: { resetKey?: unknown }) {
    // Switching pages clears the error.
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="crash">
        <Icon name="alert" size={28} />
        <h2>{t("Something went wrong on this page")}</h2>
        <p className="muted">{t("The rest of Klipno still works. If this keeps happening, the details below help fix it.")}</p>
        <pre>{error.message}{"\n"}{error.stack?.split("\n").slice(1, 6).join("\n")}</pre>
        <button className="btn primary" onClick={() => this.setState({ error: null })}>{t("Try again")}</button>
      </div>
    );
  }
}
