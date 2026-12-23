/**
 * Fallback capture of the visible tab, used when CDP does not respond.
 *
 * `captureVisibleTab` photographs whatever is in front in the window, not the requested tab. So it only
 * runs with the target tab active and inside the group, and the image is discarded if something changed
 * during the capture. The dependencies come in by parameter so the test does not need Chrome.
 */
export interface VisibleCaptureTab {
  active: boolean;
  windowId: number;
  url?: string;
}

export interface VisibleCaptureDeps {
  /** Checks group and blocked domain; throws if the tab cannot be used. */
  assertTab(tabId: number): Promise<VisibleCaptureTab>;
  capture(windowId: number): Promise<string>;
  /** Notifies when another tab in the window becomes active. Returns the function that stops observing. */
  watchActivation(windowId: number, onChange: () => void): () => void;
}

export class VisibleCaptureRefusedError extends Error {
  constructor(detail: string) {
    super(
      `SCREENSHOT_TAB_NOT_VISIBLE: ${detail} Retry, or read it with chrome_dom_query / chrome_read_page. If the image is needed, the person can turn on "Follow the tab in use" in Levitate or open that tab.`
    );
    this.name = 'VisibleCaptureRefusedError';
  }
}

export async function captureVisibleTabGuarded(
  tabId: number,
  deps: VisibleCaptureDeps
): Promise<string> {
  const before = await deps.assertTab(tabId);
  if (!before.active) {
    throw new VisibleCaptureRefusedError(
      `Tab ${tabId} is not the active tab of its window, so the viewport fallback would capture another tab.`
    );
  }

  let switched = false;
  const stopWatching = deps.watchActivation(before.windowId, () => {
    switched = true;
  });
  try {
    // Checks again with the observer already on: closes the window between the first check and it.
    const armed = await deps.assertTab(tabId);
    if (!armed.active || armed.windowId !== before.windowId) switched = true;
    const image = switched ? '' : await deps.capture(before.windowId);
    const after = await deps.assertTab(tabId);
    if (
      switched ||
      !after.active ||
      after.windowId !== before.windowId ||
      after.url !== armed.url
    ) {
      throw new VisibleCaptureRefusedError(
        `The visible tab or its page changed while tab ${tabId} was being captured; the image was discarded.`
      );
    }
    return image;
  } finally {
    stopWatching();
  }
}
