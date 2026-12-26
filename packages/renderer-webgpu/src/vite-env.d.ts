declare module '*?worker&url' {
  const url: string;
  export default url;
}

declare module '*?url' {
  const url: string;
  export default url;
}

declare module 'three/addons/libs/basis/basis_transcoder.js' {
  export interface BasisModuleInit {
    wasmBinary?: ArrayBuffer;
    onRuntimeInitialized?: () => void;
  }

  export interface BasisLevelInfo {
    origWidth: number;
    origHeight: number;
    width: number;
    height: number;
  }

  export interface BasisKTX2File {
    isValid(): boolean;
    isUASTC(): boolean;
    isETC1S(): boolean;
    isHDR(): boolean;
    getWidth(): number;
    getHeight(): number;
    getLayers(): number;
    getLevels(): number;
    getFaces(): number;
    getHasAlpha(): boolean;
    getDFDFlags(): number;
    startTranscoding(): boolean;
    getImageLevelInfo(mip: number, layer: number, face: number): BasisLevelInfo;
    getImageTranscodedSizeInBytes(
      mip: number,
      layer: number,
      face: number,
      format: number,
    ): number;
    transcodeImage(
      dst: Uint8Array,
      mip: number,
      layer: number,
      face: number,
      format: number,
      pvrtcWrap: number,
      getAlphaForOpaqueFormats: number,
      channel: number,
    ): boolean;
    close(): void;
    delete(): void;
  }

  export interface BasisRuntime {
    initializeBasis(): void;
    KTX2File?: new (data: Uint8Array) => BasisKTX2File;
  }

  export type BasisFactory = (moduleArg?: BasisModuleInit) => Promise<BasisRuntime>;
  const BASIS: BasisFactory;
  export default BASIS;
}
