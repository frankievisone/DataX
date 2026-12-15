import { Component, type ReactNode } from "react";
import { api } from "./api";

/** If a screen fails to draw, show a plain page instead of a blank window. The screen's
 *  results and revealed contacts are dropped with it; nothing is sent anywhere. */
export class CrashGuard extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="crash" role="alert">
        <h1>This screen stopped working</h1>
        <p>Your saved audiences, opt-outs and exports are safe on the drive. Go back to start this screen
          again, or lock the drive and unlock it to start fresh.</p>
        <div className="row">
          <button className="primary" onClick={() => this.setState({ failed: false })}>Go back</button>
          <button onClick={() => { this.setState({ failed: false }); api.lock(); }}>Lock the drive</button>
        </div>
      </main>
    );
  }
}
