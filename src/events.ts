import { EventEmitter } from "node:events";

export type AppEvent =
  | { type: "accounts"; at: number; reason?: string }
  | { type: "log"; at: number; ok: boolean; kind?: string; model?: string; account?: string; ms?: number }
  | { type: "gallery"; at: number; action: "add" | "delete" }
  | { type: "templates"; at: number }
  | { type: "alert"; at: number; level: "info" | "warn" | "error"; message: string; account?: string }
  | { type: "ping"; at: number };

class EventBus extends EventEmitter {
  emitEvent(event: AppEvent) {
    this.emit("event", event);
  }
}

export const eventBus = new EventBus();
eventBus.setMaxListeners(100);
