import { GAME_UI_SLOTS } from '@gerry-engine/abi';
import type { GameManifest, UiFacade, UiStateRecord, UiStateView } from './types';
import type { WasmMemoryViews } from './views';

export type UiEventEmitter = (kind: number | string, payload?: unknown) => void;

/**
 * Manages the fixed `64 x f32` `g.ui.state` slot buffer (backed directly by Wasm memory when
 * `sim_ui_state_ptr()` is exported, else a local `Float32Array(64)`) plus typed `manifest.ui`
 * property accessors installed once with `Object.defineProperty` (zero `Proxy` allocation).
 */
export class GameplayUi<M extends GameManifest = GameManifest> implements UiFacade<M> {
  private readonly views: WasmMemoryViews;
  private uiStateByteOffset = 0;
  private boundSetupToWasm = false;
  private readonly localSlots = new Float32Array(GAME_UI_SLOTS);
  private emitFn?: UiEventEmitter;
  public readonly state: UiStateRecord<M> & UiStateView<M>;

  constructor(
    views: WasmMemoryViews,
    uiSlotsManifest: Readonly<Record<string, number>>,
    onEmit?: UiEventEmitter,
  ) {
    this.views = views;
    this.emitFn = onEmit;

    const getRaw = (): Float32Array => this.getActiveSlice();

    const baseState: UiStateView<M> = {
      get raw(): Float32Array {
        return getRaw();
      },
      get(slot: number): number {
        if (slot < 0 || slot >= GAME_UI_SLOTS) return 0;
        return getRaw()[slot] ?? 0;
      },
      set(slot: number, value: number): void {
        if (slot < 0 || slot >= GAME_UI_SLOTS) return;
        getRaw()[slot] = value;
      },
    };

    for (const [key, slotIdx] of Object.entries(uiSlotsManifest)) {
      if (key in baseState) continue;
      Object.defineProperty(baseState, key, {
        enumerable: true,
        configurable: false,
        get(): number {
          return getRaw()[slotIdx] ?? 0;
        },
        set(val: number): void {
          getRaw()[slotIdx] = val;
        },
      });
    }

    this.state = baseState as UiStateRecord<M> & UiStateView<M>;
  }

  public bind(uiStateByteOffset: number): void {
    this.uiStateByteOffset = uiStateByteOffset;
    if (!this.boundSetupToWasm && uiStateByteOffset > 0 && this.views.isBound()) {
      // Flush initial slots written during setup() exactly once upon first Wasm bind
      this.boundSetupToWasm = true;
      const w = uiStateByteOffset >>> 2;
      this.views.f32.set(this.localSlots, w);
    }
  }

  public setEmitter(fn?: UiEventEmitter): void {
    this.emitFn = fn;
  }

  private getActiveSlice(): Float32Array {
    if (
      this.uiStateByteOffset > 0 &&
      this.views.isBound() &&
      this.uiStateByteOffset + GAME_UI_SLOTS * 4 <= this.views.u8.byteLength
    ) {
      const w = this.uiStateByteOffset >>> 2;
      return this.views.f32.subarray(w, w + GAME_UI_SLOTS);
    }
    return this.localSlots;
  }

  public copySnapshot(out: Float32Array): boolean {
    if (out.length < GAME_UI_SLOTS) return false;
    out.set(this.getActiveSlice());
    return true;
  }

  public emit(kind: number | string, payload?: unknown): void {
    this.emitFn?.(kind, payload);
  }
}
