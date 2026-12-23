/**
 * Which tabs are in the group, in memory and without waiting. Network and download events arrive from the
 * whole browser and must be discarded right away when the tab is not in the group.
 */
export interface GroupMemberListener {
  onJoin?(tabId: number): void;
  onLeave?(tabId: number): void;
  onOpeningEnd?(): void;
}

export class GroupMembers {
  private readonly ids = new Set<number>();
  private readonly listeners: GroupMemberListener[] = [];
  private openings = 0;

  has(tabId: number): boolean {
    return this.ids.has(tabId);
  }

  add(tabId: number): void {
    if (this.ids.has(tabId)) return;
    this.ids.add(tabId);
    for (const l of this.listeners) l.onJoin?.(tabId);
  }

  remove(tabId: number): void {
    if (!this.ids.delete(tabId)) return;
    for (const l of this.listeners) l.onLeave?.(tabId);
  }

  replaceAll(tabIds: readonly number[]): void {
    const next = new Set(tabIds);
    for (const id of [...this.ids]) if (!next.has(id)) this.remove(id);
    for (const id of next) this.add(id);
  }

  /**
   * Chrome creates the tab and only then does it join the group. While an opening of ours is in progress,
   * the observer may hold the first request and discard what is not claimed.
   */
  isOpening(): boolean {
    return this.openings > 0;
  }

  async whileOpening<T>(open: () => Promise<T>): Promise<T> {
    this.openings += 1;
    try {
      return await open();
    } finally {
      this.openings -= 1;
      if (this.openings === 0) for (const l of this.listeners) l.onOpeningEnd?.();
    }
  }

  subscribe(listener: GroupMemberListener): void {
    this.listeners.push(listener);
  }
}

export const groupMembers = new GroupMembers();
