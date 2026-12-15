"use client";

import { Component, type ReactNode } from "react";

/** Contains 3D scene failures so a broken GLB can't white-screen the app. */
export default class SceneBoundary extends Component<
  { children: ReactNode; label: string },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(err: unknown) {
    console.error(`SceneBoundary (${this.props.label}):`, err);
  }

  render() {
    if (this.state.failed) {
      return (
        <div
          style={{
            position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center",
          }}
        >
          <div className="card" style={{ padding: 20, textAlign: "center" }}>
            <p style={{ fontSize: 14, fontWeight: 600 }}>The 3D scene failed to load</p>
            <p className="muted" style={{ fontSize: 12.5, marginTop: 6 }}>A model file may be missing. Your tasks and data are unaffected.</p>
            <button
              type="button"
              className="btn-ghost"
              style={{ marginTop: 12 }}
              onClick={() => this.setState({ failed: false })}
            >
              Retry
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
