import type { KovraSystemEvent } from "./types.ts";

export type EventListener = (event: KovraSystemEvent) => void;

export class EventBus {
  private readonly listeners = new Map<string, Set<EventListener>>();
  private readonly globalListeners = new Set<EventListener>();
  private readonly history: KovraSystemEvent[] = [];
  private readonly maxHistory: number;

  constructor(maxHistory = 500) {
    this.maxHistory = maxHistory;
  }

  emit(event: KovraSystemEvent): void {
    this.history.push(event);
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }

    const typed = this.listeners.get(event.type);
    if (typed) {
      for (const listener of typed) {
        try {
          listener(event);
        } catch {
          // Keep bus isolated from listener errors.
        }
      }
    }

    for (const listener of this.globalListeners) {
      try {
        listener(event);
      } catch {
        // Keep bus isolated from listener errors.
      }
    }
  }

  on(type: KovraSystemEvent["type"], listener: EventListener): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  onAll(listener: EventListener): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  getRecent(limit = 100, taskId?: string): KovraSystemEvent[] {
    const filtered = taskId
      ? this.history.filter((evt) => evt.taskId === taskId)
      : this.history;
    return filtered.slice(-limit);
  }
}
