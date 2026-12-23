import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { FENDER_VID, findAmpModel, findCabinetModel, findEffectModel } from '../lib';
import {
  formatByteDiffs,
  formatCompactHex,
  formatFullHexDump,
  formatRelativeTime,
  parseHexPacket,
  type UsbLogEntry,
  type UsbLogSessionContext,
  type UsbPacketLogEntry,
} from '../lib/protocol/traffic_logger';
import { FuseService } from '../services/fuse.service';
import { NotificationService } from '../services/notification.service';
import { UsbDebugService, type UsbLogFilter } from '../services/usb_debug.service';

const DEFAULT_PANEL_HEIGHT = 310;
const MIN_PANEL_HEIGHT = 180;

@Component({
  selector: 'fuse-usb-debugger',
  imports: [MatButtonModule, MatIconModule, MatTooltipModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './usb_debugger.ng.html',
  styleUrl: './usb_debugger.scss',
  host: {
    '[style.height.px]': 'panelHeight()',
    role: 'region',
    'aria-label': 'USB Protocol Debugger',
  },
})
export class UsbDebuggerComponent {
  protected readonly debugService = inject(UsbDebugService);
  protected readonly fuseService = inject(FuseService);
  private readonly notifications = inject(NotificationService);

  private readonly logContainer = viewChild<ElementRef<HTMLElement>>('logContainer');

  protected readonly panelHeight = signal(DEFAULT_PANEL_HEIGHT);
  protected readonly noteDraft = signal('');
  protected readonly showRawSender = signal(false);
  protected readonly rawHexInput = signal('');
  protected readonly rawSendError = signal<string | null>(null);
  protected readonly expandedIds = signal<ReadonlySet<number>>(new Set());
  protected readonly autoScroll = signal(true);

  protected readonly entries = this.debugService.filteredEntries;
  protected readonly counts = this.debugService.counts;
  protected readonly filter = this.debugService.filter;
  protected readonly isRecording = this.debugService.isRecording;

  protected readonly modeLabel = computed(() => {
    if (!this.fuseService.connected()) return 'Disconnected';
    if (this.fuseService.isDemo()) return 'Demo Mode';
    return this.fuseService.deviceName() || 'USB Connected';
  });

  protected readonly modeClass = computed(() => {
    if (!this.fuseService.connected()) return 'is-disconnected';
    if (this.fuseService.isDemo()) return 'is-demo';
    return 'is-usb';
  });

  private resizing = false;
  private resizeStartY = 0;
  private resizeStartHeight = DEFAULT_PANEL_HEIGHT;
  private readonly onWindowPointerMove = (ev: PointerEvent) => this.handleResizeMove(ev);
  private readonly onWindowPointerUp = () => this.stopResize();

  constructor() {
    // Auto-scroll to latest entry when new packets/annotations arrive
    effect(() => {
      const len = this.entries().length;
      if (len === 0 || !this.autoScroll()) return;
      const el = this.logContainer()?.nativeElement;
      if (!el) return;
      queueMicrotask(() => {
        el.scrollTop = el.scrollHeight;
      });
    });
  }

  protected onNoteInput(event: Event): void {
    this.noteDraft.set((event.target as HTMLInputElement).value);
  }

  protected onAddNote(event: Event): void {
    event.preventDefault();
    const text = this.noteDraft().trim();
    if (!text) return;
    this.debugService.addAnnotation(text);
    this.noteDraft.set('');
  }

  protected setFilter(filter: UsbLogFilter): void {
    this.debugService.setFilter(filter);
  }

  protected toggleExpanded(id: number): void {
    this.expandedIds.update(current => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  protected isExpanded(id: number): boolean {
    return this.expandedIds().has(id);
  }

  protected onLogScroll(event: Event): void {
    const el = event.target as HTMLElement;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    this.autoScroll.set(distanceFromBottom < 36);
  }

  protected toggleRawSender(): void {
    this.showRawSender.update(v => !v);
    this.rawSendError.set(null);
  }

  protected onRawHexInput(event: Event): void {
    this.rawHexInput.set((event.target as HTMLInputElement).value);
    if (this.rawSendError()) {
      this.rawSendError.set(null);
    }
  }

  protected fillRawPreset(hex: string): void {
    this.rawHexInput.set(hex);
    this.rawSendError.set(null);
  }

  protected async onSendRawPacket(event: Event): Promise<void> {
    event.preventDefault();
    const parsed = parseHexPacket(this.rawHexInput());
    if (!(parsed instanceof Uint8Array)) {
      this.rawSendError.set(parsed.error);
      return;
    }

    this.rawSendError.set(null);
    try {
      await this.debugService.sendRawPacket(parsed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.rawSendError.set(msg);
    }
  }

  protected async copyLogForLlm(): Promise<void> {
    const report = this.debugService.buildLlmReport(this.buildSessionContext());
    try {
      await navigator.clipboard.writeText(report);
      const count = this.counts().total;
      this.notifications.info(`Copied ${count} log ${count === 1 ? 'entry' : 'entries'} for LLM.`);
    } catch {
      this.downloadLog();
      this.notifications.info('Clipboard unavailable — downloaded log file instead.');
    }
  }

  protected downloadLog(): void {
    const report = this.debugService.buildLlmReport(this.buildSessionContext());
    const blob = new Blob([report], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const link = document.createElement('a');
    link.href = url;
    link.download = `mustang-usb-log-${stamp}.md`;
    link.click();
    URL.revokeObjectURL(url);
  }

  protected async copySinglePacket(entry: UsbPacketLogEntry, event: Event): Promise<void> {
    event.stopPropagation();
    const text = `${entry.direction.toUpperCase()} ${entry.label} — ${entry.summary}\n${formatFullHexDump(entry.raw)}`;
    try {
      await navigator.clipboard.writeText(text);
      this.notifications.info(`Copied packet #${entry.id}.`);
    } catch {
      this.notifications.error('Could not copy to clipboard.');
    }
  }

  protected clearLog(): void {
    this.debugService.clear();
    this.expandedIds.set(new Set());
  }

  protected closePanel(): void {
    this.stopResize();
    this.debugService.close();
  }

  protected startResize(event: PointerEvent): void {
    event.preventDefault();
    this.resizing = true;
    this.resizeStartY = event.clientY;
    this.resizeStartHeight = this.panelHeight();
    window.addEventListener('pointermove', this.onWindowPointerMove);
    window.addEventListener('pointerup', this.onWindowPointerUp);
    window.addEventListener('pointercancel', this.onWindowPointerUp);
  }

  private handleResizeMove(event: PointerEvent): void {
    if (!this.resizing) return;
    const maxHeight = Math.max(MIN_PANEL_HEIGHT, Math.floor(window.innerHeight * 0.78));
    const delta = this.resizeStartY - event.clientY;
    const next = Math.max(MIN_PANEL_HEIGHT, Math.min(maxHeight, this.resizeStartHeight + delta));
    this.panelHeight.set(next);
  }

  private stopResize(): void {
    if (!this.resizing) return;
    this.resizing = false;
    window.removeEventListener('pointermove', this.onWindowPointerMove);
    window.removeEventListener('pointerup', this.onWindowPointerUp);
    window.removeEventListener('pointercancel', this.onWindowPointerUp);
  }

  protected formatTime(ms: number): string {
    return formatRelativeTime(ms);
  }

  protected formatDiffs(entry: UsbPacketLogEntry): string {
    return formatByteDiffs(entry.diffs);
  }

  protected formatCompact(raw: Uint8Array): string {
    return formatCompactHex(raw);
  }

  protected formatDump(raw: Uint8Array): string {
    return formatFullHexDump(raw);
  }

  protected trackEntry(_index: number, entry: UsbLogEntry): number {
    return entry.id;
  }

  private buildSessionContext(): UsbLogSessionContext {
    const state = this.fuseService.state();
    const ampModelId = state.amp.modelId;
    const cabinetId = state.amp.cabinetId;
    const presetSlot = state.currentPresetSlot;
    const presetName = presetSlot !== null ? (state.presets.get(presetSlot)?.name ?? null) : null;

    const effects = state.slots
      .map((slotState, slot) => {
        if (!slotState) return null;
        return {
          slot,
          dspType: slotState.type,
          modelId: slotState.modelId,
          name: findEffectModel(slotState.modelId)?.name ?? 'Unknown Effect',
          enabled: slotState.enabled,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    const mode: UsbLogSessionContext['mode'] = !state.connected
      ? 'disconnected'
      : this.fuseService.isDemo()
        ? 'demo'
        : 'usb';

    return {
      capturedAtIso: new Date().toISOString(),
      mode,
      deviceName: this.fuseService.deviceName(),
      vendorId: mode === 'usb' ? FENDER_VID : undefined,
      productId: this.fuseService.productId(),
      deviceSpec: this.fuseService.deviceSpec(),
      presetSlot,
      presetName,
      ampModelId,
      ampModelName: findAmpModel(ampModelId)?.name ?? 'Unknown Amp',
      cabinetId,
      cabinetName: findCabinetModel(cabinetId)?.name ?? `Cabinet ${cabinetId}`,
      effects,
    };
  }
}
