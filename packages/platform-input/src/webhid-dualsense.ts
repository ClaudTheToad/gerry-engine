import { INPUT_STATUS_WEBHID_ACTIVE } from '@gerry-engine/abi';
import type { InputTransport } from './transport';

export const SONY_VENDOR_ID = 0x054c;
export const DUALSENSE_PRODUCT_ID = 0x0ce6;
export const DUALSENSE_EDGE_PRODUCT_ID = 0x0df2;

export type AdaptiveTriggerEffect =
  | { readonly mode: 'off' }
  | { readonly mode: 'continuous'; readonly startPosition: number; readonly force: number }
  | {
      readonly mode: 'weapon-section';
      readonly startPosition: number;
      readonly endPosition: number;
      readonly force: number;
    };

export interface HidCollectionInfoLike {
  readonly outputReports?: ReadonlyArray<{ readonly reportId?: number }>;
}

export interface HidDeviceLike {
  readonly opened: boolean;
  readonly vendorId: number;
  readonly productId: number;
  readonly productName: string;
  readonly collections?: ReadonlyArray<HidCollectionInfoLike>;
  open(): Promise<void>;
  close(): Promise<void>;
  sendReport(reportId: number, data: BufferSource): Promise<void>;
}

export interface WebHidDualSenseOptions {
  readonly onDisconnect?: () => void;
}

export interface HidConnectionEventLike {
  readonly device?: HidDeviceLike;
}

export interface NavigatorHidLike {
  requestDevice(options: {
    filters: ReadonlyArray<{ vendorId: number; productId?: number }>;
  }): Promise<HidDeviceLike[]>;
  addEventListener?: (type: 'disconnect', listener: (ev: HidConnectionEventLike) => void) => void;
  removeEventListener?: (
    type: 'disconnect',
    listener: (ev: HidConnectionEventLike) => void,
  ) => void;
}

/**
 * Opt-In Tier-2 Chromium Desktop Pro-Peripheral Module (`navigator.hid`).
 *
 * Strictly progressive enhancement: never required for baseline gameplay (unsupported in
 * Firefox & Safari, and bypassed for Windows XInput controllers), used exclusively when
 * a user explicitly pairs a DualSense / DualSense Edge for L2/R2 adaptive triggers & LEDs.
 */
export class WebHidDualSenseModule {
  private readonly transport: InputTransport;
  private readonly hidApi: NavigatorHidLike | null;
  private readonly onDisconnect?: () => void;
  private device: HidDeviceLike | null = null;
  private disconnectSubscribed = false;
  // Pre-allocated 47-byte USB Output Report 0x02 payload (zero runtime allocations).
  private readonly usbReport02 = new Uint8Array(47);

  private readonly boundOnDisconnect = (ev: HidConnectionEventLike): void => {
    if (!this.device) return;
    if (!ev.device || ev.device === this.device || !this.device.opened) {
      this.device = null;
      this.transport.updateStatusFlag(INPUT_STATUS_WEBHID_ACTIVE, false);
      this.onDisconnect?.();
    }
  };

  public constructor(
    transport: InputTransport,
    customHid?: NavigatorHidLike | null,
    options?: WebHidDualSenseOptions,
  ) {
    this.transport = transport;
    this.onDisconnect = options?.onDisconnect;
    if (customHid !== undefined) {
      this.hidApi = customHid;
    } else if (typeof navigator !== 'undefined' && 'hid' in navigator) {
      this.hidApi = (navigator as unknown as { hid: NavigatorHidLike }).hid;
    } else {
      this.hidApi = null;
    }
  }

  public isSupported(): boolean {
    return this.hidApi !== null;
  }

  public isConnected(): boolean {
    return Boolean(this.device && this.device.opened);
  }

  public async requestAndConnect(): Promise<boolean> {
    if (!this.hidApi) return false;
    try {
      const devices = await this.hidApi.requestDevice({
        filters: [
          { vendorId: SONY_VENDOR_ID, productId: DUALSENSE_PRODUCT_ID },
          { vendorId: SONY_VENDOR_ID, productId: DUALSENSE_EDGE_PRODUCT_ID },
        ],
      });
      const target = devices[0];
      if (!target) {
        // User cancelled the device chooser: preserve existing active connection status!
        return this.isConnected();
      }

      // Close prior open HIDDevice handle to prevent device leaks on reconnect
      const hadPriorDevice = this.device !== null && this.device !== target;
      if (hadPriorDevice && this.device!.opened) {
        try {
          await this.device!.close();
        } catch {
          // Best-effort close on stale device
        }
      }

      if (!target.opened) {
        try {
          await target.open();
        } catch (openErr) {
          if (hadPriorDevice) {
            if (
              this.disconnectSubscribed &&
              typeof this.hidApi.removeEventListener === 'function'
            ) {
              this.hidApi.removeEventListener('disconnect', this.boundOnDisconnect);
              this.disconnectSubscribed = false;
            }
            this.device = null;
            this.transport.updateStatusFlag(INPUT_STATUS_WEBHID_ACTIVE, false);
            this.onDisconnect?.();
          }
          throw openErr;
        }
      }
      this.device = target;
      if (!this.disconnectSubscribed && typeof this.hidApi.addEventListener === 'function') {
        this.hidApi.addEventListener('disconnect', this.boundOnDisconnect);
        this.disconnectSubscribed = true;
      }
      this.transport.updateStatusFlag(INPUT_STATUS_WEBHID_ACTIVE, true);
      return true;
    } catch {
      if (!this.isConnected()) {
        if (
          this.disconnectSubscribed &&
          this.hidApi &&
          typeof this.hidApi.removeEventListener === 'function'
        ) {
          this.hidApi.removeEventListener('disconnect', this.boundOnDisconnect);
          this.disconnectSubscribed = false;
        }
        this.device = null;
        this.transport.updateStatusFlag(INPUT_STATUS_WEBHID_ACTIVE, false);
        return false;
      }
      return true;
    }
  }

  private supportsUsbOutputReport02(device: HidDeviceLike): boolean {
    const collections = device.collections;
    if (!collections || collections.length === 0) {
      return true; // Minimal stub or unspecified collections
    }
    for (const col of collections) {
      if (col.outputReports?.some((r: { readonly reportId?: number }) => r.reportId === 0x02)) {
        return true;
      }
    }
    return false;
  }

  public async setAdaptiveTriggers(
    leftEffect: AdaptiveTriggerEffect,
    rightEffect: AdaptiveTriggerEffect,
  ): Promise<boolean> {
    if (!this.device || !this.device.opened) return false;
    if (!this.supportsUsbOutputReport02(this.device)) {
      // Bluetooth DualSense uses Report 0x31 with CRC-32; skip sending invalid USB Report 0x02
      return false;
    }
    const buf = this.usbReport02;
    buf.fill(0);
    // DualSense USB Report 0x02 valid-flag bits: bit 2 = R2 trigger, bit 3 = L2 trigger
    buf[0] = 0x04 | 0x08;
    encodeTriggerBlock(buf, 10, rightEffect); // Right trigger block bytes 10..20
    encodeTriggerBlock(buf, 21, leftEffect); // Left trigger block bytes 21..31
    try {
      await this.device.sendReport(0x02, buf);
      return true;
    } catch {
      return false;
    }
  }

  public async disconnect(): Promise<void> {
    if (this.disconnectSubscribed && this.hidApi && typeof this.hidApi.removeEventListener === 'function') {
      this.hidApi.removeEventListener('disconnect', this.boundOnDisconnect);
      this.disconnectSubscribed = false;
    }
    if (this.device && this.device.opened) {
      try {
        await this.device.close();
      } catch {
        // Ignore close errors on already-disconnected USB device
      }
    }
    this.device = null;
    this.transport.updateStatusFlag(INPUT_STATUS_WEBHID_ACTIVE, false);
  }
}

function encodeTriggerBlock(
  out: Uint8Array,
  offset: number,
  effect: AdaptiveTriggerEffect,
): void {
  switch (effect.mode) {
    case 'off':
      out[offset] = 0x05;
      break;
    case 'continuous':
      out[offset] = 0x01;
      out[offset + 1] = clampByte(effect.startPosition);
      out[offset + 2] = clampByte(effect.force);
      break;
    case 'weapon-section': {
      const start = clampByte(effect.startPosition);
      const end = Math.max(start, clampByte(effect.endPosition));
      out[offset] = 0x02;
      out[offset + 1] = start;
      out[offset + 2] = end;
      out[offset + 3] = clampByte(effect.force);
      break;
    }
  }
}

function clampByte(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(255, Math.round(v)));
}
