/**
 * What A2A keeps about a task beyond the run itself: the conversation's `contextId`, the messages the
 * client sent (stripped of file bytes), and whether the client canceled it. A run started through the
 * API has no entry: its contextId is its own id.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { partKind, textPart, type Message, type Part } from "./types.js";

export interface TaskRecord {
  contextId: string;
  owner: string;
  pipeline: string;
  /** When the task was created (ms). */
  at: number;
  /** The client canceled it: it reads as canceled whatever the run did after. */
  canceledAt?: number;
  /** The client's messages, oldest first, without file bytes. */
  history: Message[];
}

const MAX_TASKS = 5000;
const MAX_HISTORY = 50;
const MAX_TEXT = 8000;

/** A part as it is kept in history: files and large data become a note of what was sent. */
function stripPart(p: Part): Part {
  const kind = partKind(p);
  if (kind === "text") return textPart(p.text!.length > MAX_TEXT ? `${p.text!.slice(0, MAX_TEXT)}...` : p.text!);
  if (kind === "raw") return textPart(`[file ${p.filename ?? "(unnamed)"}${p.mediaType ? `, ${p.mediaType}` : ""}, about ${Math.floor((p.raw!.length * 3) / 4)} bytes: not kept]`);
  if (kind === "data") {
    const size = JSON.stringify(p.data)?.length ?? 0;
    return size > MAX_TEXT ? textPart(`[structured data, ${size} characters: not kept]`) : { data: p.data, mediaType: "application/json" };
  }
  return textPart("[link: not kept]");
}

/** A message as history keeps it. */
export function stripMessage(m: Message): Message {
  return { messageId: m.messageId, role: m.role, parts: m.parts.map(stripPart), ...(m.contextId ? { contextId: m.contextId } : {}), ...(m.taskId ? { taskId: m.taskId } : {}) };
}

/** Tasks by id, persisted to one file: written a moment after a change (atomically), capped, read back at startup. */
export class TaskIndex {
  private tasks = new Map<string, TaskRecord>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dirty = false;

  constructor(private file: string, private o: { delayMs?: number; max?: number; warn?: (message: string) => void; saved?: () => void } = {}) {
    try {
      if (existsSync(file)) for (const [id, rec] of Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, TaskRecord>)) this.tasks.set(id, rec);
    } catch (err) {
      o.warn?.(`${file} could not be read, so A2A forgets earlier tasks' contexts: ${err instanceof Error ? err.message : err}`);
    }
  }

  get(id: string): TaskRecord | undefined {
    return this.tasks.get(id);
  }

  set(id: string, rec: TaskRecord): void {
    this.tasks.delete(id);
    this.tasks.set(id, rec);
    const max = this.o.max ?? MAX_TASKS;
    while (this.tasks.size > max) this.tasks.delete(this.tasks.keys().next().value!);
    this.changed();
  }

  /** Add a client message to a task's history. */
  remember(id: string, message: Message): void {
    const rec = this.tasks.get(id);
    if (!rec) return;
    rec.history = [...rec.history, stripMessage(message)].slice(-MAX_HISTORY);
    this.changed();
  }

  /** Mark a task canceled; a run without an entry gets one (so the answer stays canceled). */
  cancel(id: string, fallback: Pick<TaskRecord, "owner" | "pipeline">): TaskRecord {
    const rec = this.tasks.get(id) ?? { contextId: id, owner: fallback.owner, pipeline: fallback.pipeline, at: Date.now(), history: [] };
    rec.canceledAt = Date.now();
    this.set(id, rec);
    return rec;
  }

  private changed() {
    this.dirty = true;
    this.timer ??= setTimeout(() => this.flush(), this.o.delayMs ?? 250);
    this.timer.unref?.();
  }

  /** Write now, if anything changed. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.dirty) return;
    this.dirty = false;
    try {
      writeFileSync(`${this.file}.tmp`, JSON.stringify(Object.fromEntries(this.tasks)));
      renameSync(`${this.file}.tmp`, this.file);
      this.o.saved?.();
    } catch (err) {
      this.o.warn?.(`could not save ${this.file}: ${err instanceof Error ? err.message : err}`);
    }
  }
}
