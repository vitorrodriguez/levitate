/**
 * Keeps the page working without showing its tab.
 *
 * In the background Chrome hides the page: `visibilityState` turns "hidden", there is no animation frame,
 * timers tick once a second and the CDP mouse waits for a frame. Two CDP calls solve it together, and
 * neither one alone:
 *
 * - `Emulation.setFocusEmulationEnabled` makes the page see itself as visible and focused, but with only
 * one
 *   frame per second;
 * - `Page.startScreencast` makes Chrome paint every frame. The image is 16 pixels and
 *   nobody reads it. The frames are deliberately not acknowledged: that way Chrome stops sending them
 *   after the first ones and keeps painting.
 *
 * The dependencies come in by parameter so the test does not need Chrome.
 */
export interface WakeDeps {
  /** Attaches the debugger to the tab, if not attached yet. */
  attach(tabId: number): Promise<unknown>;
  send(tabId: number, method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export interface WakeHold {
  /** false: Chrome did not allow it, and the page stays as Chrome leaves it. */
  ok: boolean;
  release(): void;
}

interface AwakeTab {
  users: number;
  focus: Promise<unknown> | null;
  frames: Promise<unknown> | null;
  timers: Array<ReturnType<typeof setTimeout>>;
}

/** Painting costs CPU: stops soon after the last tool. */
export const FRAMES_IDLE_MS = 3_000;
/**
 * Focus lasts longer, because losing it closes an open menu between one tool and the next. It also ends:
 * while it lasts, the site thinks the person is looking (marks a message as read, does not notify).
 */
export const FOCUS_IDLE_MS = 120_000;

const SCREENCAST = { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16 };

export class TabWaker {
  private readonly tabs = new Map<number, AwakeTab>();

  constructor(private readonly deps: WakeDeps) {}

  /** Wakes the tab until `release`. Simultaneous calls on the same tab share the same state. */
  async hold(tabId: number): Promise<WakeHold> {
    let tab = this.tabs.get(tabId);
    if (!tab) {
      tab = { users: 0, focus: null, frames: null, timers: [] };
      this.tabs.set(tabId, tab);
    }
    const mine = tab;
    mine.users += 1;
    this.clearTimers(mine);

    mine.focus ??= this.deps
      .attach(tabId)
      .then(() => this.deps.send(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }));
    mine.frames ??= mine.focus.then(() => this.deps.send(tabId, 'Page.startScreencast', SCREENCAST));
    const ok = await mine.frames.then(
      () => true,
      () => {
        // The next tool tries again.
        mine.focus = null;
        mine.frames = null;
        return false;
      }
    );

    let released = false;
    return {
      ok,
      release: () => {
        if (released) return;
        released = true;
        mine.users -= 1;
        if (mine.users === 0 && this.tabs.get(tabId) === mine) this.scheduleSleep(tabId, mine);
      },
    };
  }

  /**
   * Asks for a new frame, even if nothing changed on the page. The capture waits for one, and in the
   * background it may not come: only restarting the screencast forces it.
   */
  async redraw(tabId: number): Promise<void> {
    if (!this.tabs.get(tabId)?.frames) return;
    await this.deps.send(tabId, 'Page.stopScreencast');
    await this.deps.send(tabId, 'Page.startScreencast', SCREENCAST);
  }

  /** The debugger left the tab: Chrome has already undone everything. */
  forget(tabId: number): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    this.clearTimers(tab);
    this.tabs.delete(tabId);
  }

  private clearTimers(tab: AwakeTab): void {
    for (const timer of tab.timers) clearTimeout(timer);
    tab.timers = [];
  }

  private scheduleSleep(tabId: number, tab: AwakeTab): void {
    if (!tab.focus) return this.forget(tabId);
    tab.timers = [
      setTimeout(() => {
        tab.frames = null;
        void this.deps.send(tabId, 'Page.stopScreencast').catch(() => {});
      }, FRAMES_IDLE_MS),
      setTimeout(() => {
        this.forget(tabId);
        void this.deps
          .send(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: false })
          .catch(() => {});
      }, FOCUS_IDLE_MS),
    ];
  }
}
