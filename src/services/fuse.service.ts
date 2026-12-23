import { computed, inject, Injectable, NgZone, signal } from '@angular/core';
import { FuseAPI, type MustangDeviceSpec } from '../lib';
import { Store } from '../lib/store';
import { Protocol } from '../lib/protocol/protocol';
import { DemoProtocol } from '../lib/protocol/demo_protocol';
import { type IProtocol } from '../lib/protocol/protocol_interface';
import { NotificationService } from './notification.service';
import { UsbDebugService } from './usb_debug.service';

@Injectable({ providedIn: 'root' })
export class FuseService {
  private readonly notifications = inject(NotificationService);
  private readonly usbDebug = inject(UsbDebugService);
  private readonly zone = inject(NgZone);
  private store = new Store();
  private storeUnsubscribe?: () => void;
  private protocol: IProtocol = new Protocol();
  private sessionVersion = 0;
  private demoInitializing = false;

  public api = this.createApi(this.store, this.protocol);
  public state = signal(this.store.getState());
  public isDemo = signal(false);
  public connecting = signal(false);
  public deviceName = signal<string | null>(null);
  public productId = signal<number | undefined>(undefined);
  public deviceSpec = signal<MustangDeviceSpec | undefined>(undefined);

  public connected = computed(() => this.state().connected);
  public refreshing = computed(() => this.state().refreshing);
  public amp = computed(() => this.state().amp);
  public effects = computed(() => this.state().slots);
  public presets = computed(() => this.state().presets);
  public presetDetails = computed(() => this.state().presetDetails);
  public currentPresetSlot = computed(() => this.state().currentPresetSlot);

  constructor() {
    this.attachStore(this.store);
    this.usbDebug.attachProtocol(this.protocol);
  }

  private attachStore(nextStore: Store): void {
    this.storeUnsubscribe?.();
    this.store = nextStore;
    this.storeUnsubscribe = this.store.subscribe(state => {
      if (NgZone.isInAngularZone()) {
        this.state.set({ ...state });
      } else {
        this.zone.run(() => {
          this.state.set({ ...state });
        });
      }
    });
  }

  private createApi(store: Store, protocol: IProtocol): FuseAPI {
    const api = new FuseAPI(store, protocol);
    api.onConnectionLost = () => {
      if (this.api !== api) return;
      this.zone.run(() => {
        this.deviceName.set(null);
        this.productId.set(undefined);
        this.deviceSpec.set(undefined);
      });
      this.notifications.error('Amplifier disconnected');
    };
    return api;
  }

  async connect(): Promise<boolean> {
    if (this.connecting()) return false;
    if (!this.isSupported()) {
      this.notifications.error('WebHID is not supported in this browser');
      return false;
    }

    const version = ++this.sessionVersion;

    // Prompt the USB device chooser BEFORE entering the "Connecting…" busy state.
    // This keeps the button in its default state while the OS dialog is open and prevents
    // getting stuck on "Connecting…" if the user cancels (including Chromium/macOS picker quirks).
    let selectedDevice: HIDDevice | null;
    try {
      selectedDevice = await Protocol.requestDevice();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[FuseService] Device selection failed:', err);
      this.notifications.error(`Could not connect to amplifier: ${msg}`);
      return false;
    }

    if (!selectedDevice || version !== this.sessionVersion || this.connecting()) {
      return false;
    }

    this.zone.run(() => this.connecting.set(true));
    try {
      const nextStore = new Store();
      const physicalProtocol = new Protocol({ device: selectedDevice });
      const physicalApi = this.createApi(nextStore, physicalProtocol);
      // Attach before connect() so handshake & initial state dump are captured when debugging.
      this.usbDebug.attachProtocol(physicalProtocol);
      const connected = await physicalApi.connect();

      if (!connected) {
        this.usbDebug.attachProtocol(this.protocol);
        if (physicalProtocol.lastError) {
          this.notifications.error(`Could not connect to amplifier: ${physicalProtocol.lastError}`);
        }
        // Connection failed — keep existing Demo mode active.
        return false;
      }

      if (version !== this.sessionVersion) {
        this.usbDebug.attachProtocol(this.protocol);
        await physicalApi.disconnect();
        return false;
      }

      // Real physical amp connected successfully — tear down previous session without
      // clobbering the newly synced Store, then swap API + Store atomically.
      const previousApi = this.api;
      this.protocol = physicalProtocol;
      this.api = physicalApi;
      this.zone.run(() => {
        this.isDemo.set(false);
        this.deviceName.set(physicalProtocol.deviceName?.trim() || null);
        this.productId.set(physicalProtocol.productId);
        this.deviceSpec.set(physicalProtocol.deviceSpec);
      });
      this.attachStore(nextStore);
      await previousApi.disconnect();
      return true;
    } catch (err) {
      this.usbDebug.attachProtocol(this.protocol);
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[FuseService] Connection failed:', err);
      this.notifications.error(`Could not connect to amplifier: ${msg}`);
      return false;
    } finally {
      this.zone.run(() => this.connecting.set(false));
    }
  }

  async resync(): Promise<void> {
    if (!this.connected() || this.connecting() || this.refreshing()) return;
    await this.api.syncState();
    this.notifications.info('Synced state from amplifier.');
  }

  async disconnect(): Promise<void> {
    this.sessionVersion++;
    await this.api.disconnect();
    this.zone.run(() => {
      this.isDemo.set(false);
      this.deviceName.set(null);
      this.productId.set(undefined);
      this.deviceSpec.set(undefined);
    });
  }

  async enableDemo(): Promise<boolean> {
    if (this.connecting() || this.demoInitializing) return false;
    const version = ++this.sessionVersion;
    this.demoInitializing = true;
    try {
      const nextStore = new Store();
      const demoProtocol = new DemoProtocol();
      const demoApi = this.createApi(nextStore, demoProtocol);
      this.usbDebug.attachProtocol(demoProtocol);
      const connected = await demoApi.connect();

      if (version !== this.sessionVersion) {
        this.usbDebug.attachProtocol(this.protocol);
        await demoApi.disconnect();
        return false;
      }

      const previousApi = this.api;
      this.protocol = demoProtocol;
      this.api = demoApi;
      this.zone.run(() => {
        this.isDemo.set(true);
        this.deviceName.set(null);
        this.productId.set(undefined);
        this.deviceSpec.set(undefined);
      });
      this.attachStore(nextStore);
      await previousApi.disconnect();
      return connected;
    } finally {
      this.demoInitializing = false;
    }
  }

  isSupported(): boolean {
    return Protocol.isHidSupported();
  }
}
