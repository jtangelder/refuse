import { computed, inject, Injectable, NgZone, signal } from '@angular/core';
import { type IProtocol } from '../lib/protocol/protocol_interface';
import { enqueueWrite } from '../lib/protocol/write_queue';
import {
  classifyPacket,
  computeByteDiff,
  formatUsbLogForLlm,
  hexByte,
  type UsbLogEntry,
  type UsbLogSessionContext,
  type UsbPacketLogEntry,
  type UsbTrafficDirection,
} from '../lib/protocol/traffic_logger';

export type UsbLogFilter = 'all' | 'in' | 'out' | 'unknown' | 'notes';

const MAX_LOG_ENTRIES = 2000;

@Injectable({ providedIn: 'root' })
export class UsbDebugService {
  private readonly zone = inject(NgZone);

  private attachedProtocol: IProtocol | null = null;
  private onInPacket?: (data: Uint8Array) => void;
  private onOutPacket?: (data: Uint8Array) => void;

  private nextId = 1;
  private sessionStartMs: number | null = null;
  private lastEntryMs: number | null = null;
  private lastBySignature = new Map<string, { id: number; raw: Uint8Array }>();

  public readonly isOpen = signal(false);
  public readonly isRecording = signal(false);
  public readonly entries = signal<UsbLogEntry[]>([]);
  public readonly filter = signal<UsbLogFilter>('all');

  public readonly counts = computed(() => {
    const all = this.entries();
    let inCount = 0;
    let outCount = 0;
    let unknownCount = 0;
    let noteCount = 0;
    for (const entry of all) {
      if (entry.kind === 'note') {
        noteCount++;
      } else {
        if (entry.direction === 'in') inCount++;
        else outCount++;
        if (entry.isUnknown) unknownCount++;
      }
    }
    return {
      total: all.length,
      in: inCount,
      out: outCount,
      unknown: unknownCount,
      notes: noteCount,
    };
  });

  public readonly filteredEntries = computed(() => {
    const mode = this.filter();
    const all = this.entries();
    if (mode === 'all') return all;
    if (mode === 'notes') return all.filter(e => e.kind === 'note');
    if (mode === 'unknown') return all.filter(e => e.kind === 'note' || e.isUnknown);
    return all.filter(e => e.kind === 'note' || e.direction === mode);
  });

  /**
   * Attach traffic listeners to the active protocol instance.
   * Safe to call whenever FuseService switches between Demo and physical USB sessions.
   */
  public attachProtocol(protocol: IProtocol | null): void {
    if (this.attachedProtocol === protocol) return;
    this.detachProtocol();
    if (!protocol) return;

    const inHandler = (data: Uint8Array) => this.recordPacket('in', data);
    const outHandler = (data: Uint8Array) => this.recordPacket('out', data);

    protocol.addEventListener(inHandler);
    protocol.addSendListener?.(outHandler);

    this.attachedProtocol = protocol;
    this.onInPacket = inHandler;
    this.onOutPacket = outHandler;
  }

  public detachProtocol(): void {
    if (!this.attachedProtocol) return;
    if (this.onInPacket) {
      this.attachedProtocol.removeEventListener(this.onInPacket);
    }
    if (this.onOutPacket) {
      this.attachedProtocol.removeSendListener?.(this.onOutPacket);
    }
    this.attachedProtocol = null;
    this.onInPacket = undefined;
    this.onOutPacket = undefined;
  }

  public open(): void {
    this.isOpen.set(true);
    if (!this.isRecording()) {
      this.isRecording.set(true);
    }
  }

  public close(): void {
    this.isOpen.set(false);
    this.isRecording.set(false);
  }

  public setRecording(recording: boolean): void {
    this.isRecording.set(recording);
  }

  public toggleRecording(): void {
    this.isRecording.update(v => !v);
  }

  public setFilter(filter: UsbLogFilter): void {
    this.filter.set(filter);
  }

  public clear(): void {
    this.nextId = 1;
    this.sessionStartMs = null;
    this.lastEntryMs = null;
    this.lastBySignature.clear();
    this.entries.set([]);
  }

  /**
   * Append a user annotation marker to the live timeline.
   */
  public addAnnotation(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;

    const now = Date.now();
    if (this.sessionStartMs === null) {
      this.sessionStartMs = now;
    }
    const deltaMs = this.lastEntryMs === null ? 0 : Math.max(0, now - this.lastEntryMs);
    this.lastEntryMs = now;

    const entry: UsbLogEntry = {
      kind: 'note',
      id: this.nextId++,
      timestampMs: now,
      relativeMs: Math.max(0, now - this.sessionStartMs),
      deltaMs,
      text: trimmed,
    };

    this.appendEntry(entry);
  }

  /**
   * Transmit a raw 64-byte HID packet through the active protocol's write queue
   * for protocol experimentation (e.g., probing tuner or undocumented opcodes).
   */
  public async sendRawPacket(packet: Uint8Array): Promise<void> {
    if (!this.attachedProtocol || !this.attachedProtocol.isConnected) {
      throw new Error('No active amplifier connection.');
    }
    const copy = new Uint8Array(packet);
    await enqueueWrite(this.attachedProtocol, () => copy);
  }

  public buildLlmReport(context: UsbLogSessionContext): string {
    return formatUsbLogForLlm(this.entries(), context);
  }

  private recordPacket(direction: UsbTrafficDirection, data: Uint8Array): void {
    if (!this.isRecording()) return;

    const now = Date.now();
    if (this.sessionStartMs === null) {
      this.sessionStartMs = now;
    }
    const deltaMs = this.lastEntryMs === null ? 0 : Math.max(0, now - this.lastEntryMs);
    this.lastEntryMs = now;

    const raw = new Uint8Array(data);
    const classification = classifyPacket(direction, raw);

    // Group diffs by (direction, byte0, byte1) so consecutive knob turns or tuner frames diff cleanly.
    const sigKey = `${direction}:${hexByte(raw[0] ?? 0)}:${hexByte(raw[1] ?? 0)}`;
    const prev = this.lastBySignature.get(sigKey);
    const id = this.nextId++;
    const diffs = prev ? computeByteDiff(prev.raw, raw) : [];
    const diffVsId = prev && diffs.length > 0 ? prev.id : undefined;
    this.lastBySignature.set(sigKey, { id, raw });

    const entry: UsbPacketLogEntry = {
      kind: 'packet',
      id,
      timestampMs: now,
      relativeMs: Math.max(0, now - this.sessionStartMs),
      deltaMs,
      direction,
      raw,
      label: classification.label,
      summary: classification.summary,
      isUnknown: classification.isUnknown,
      diffVsId,
      diffs,
    };

    this.appendEntry(entry);
  }

  private appendEntry(entry: UsbLogEntry): void {
    const apply = () => {
      this.entries.update(prev => {
        if (prev.length >= MAX_LOG_ENTRIES) {
          return [...prev.slice(prev.length - MAX_LOG_ENTRIES + 1), entry];
        }
        return [...prev, entry];
      });
    };

    if (NgZone.isInAngularZone()) {
      apply();
    } else {
      this.zone.run(apply);
    }
  }
}
