export function decodeFloat16(h: number): number;
export function srgbByteToLinear(u8: number): number;
export function linearToSrgb01(lin: number): number;
export function median(values: readonly number[]): number;
export function percentile(values: readonly number[], p: number): number;

export interface RgbErrorMetrics {
  readonly mse: number;
  readonly rmse: number;
  readonly mae: number;
  readonly psnrDb: number;
  readonly biasPct: number;
  readonly meanCand: number;
  readonly meanRef: number;
}

export function computeRgbErrorMetrics(
  candRgb: ArrayLike<number>,
  refRgb: ArrayLike<number>,
  peakValue?: number,
): RgbErrorMetrics;

export function computeSsim(
  lumaA: ArrayLike<number>,
  lumaB: ArrayLike<number>,
  width: number,
  height: number,
): number;

export interface ResidualPsd2dResult {
  readonly cropSize: number;
  readonly totalAcPower: number;
  readonly lowBandPower: number;
  readonly midBandPower: number;
  readonly highBandPower: number;
  readonly lowBandPct: number;
  readonly midBandPct: number;
  readonly highBandPct: number;
}

export function compute2dResidualPsd(
  lumaCand: ArrayLike<number>,
  lumaRef: ArrayLike<number>,
  width: number,
  height: number,
  cropSize?: number,
): ResidualPsd2dResult;

export interface TemporalShimmerResult {
  readonly frameCount: number;
  readonly meanPixelStd01: number;
  readonly p95PixelStd01: number;
  readonly maxPixelStd01: number;
  readonly meanPixelStd255: number;
  readonly p95PixelStd255: number;
  readonly frameMeanStd01: number;
}

export function computeTemporalShimmer(
  framesLuma: readonly ArrayLike<number>[],
): TemporalShimmerResult;

export interface EdgeMaskedTemporalShimmerResult extends TemporalShimmerResult {
  readonly edgePixelCount: number;
  readonly flatPixelCount: number;
  readonly edgeMeanPixelStd255: number;
  readonly edgeP95PixelStd255: number;
  readonly flatMeanPixelStd255: number;
}

export function computeEdgeMaskedTemporalShimmer(
  framesLuma: readonly ArrayLike<number>[],
  width: number,
  height: number,
  edgeGradThreshold?: number,
): EdgeMaskedTemporalShimmerResult;

export interface GpuPassEntry {
  readonly kind: 'render' | 'compute';
  readonly label: string;
  readonly colorCount: number;
  readonly hasDepth: boolean;
  readonly w: number;
  readonly h: number;
  readonly fmt: string;
  readonly durMs: number;
}

export interface GpuFrameSample {
  readonly wallMs: number;
  readonly totalPassMs: number;
  readonly spanMs: number;
  readonly entries: readonly GpuPassEntry[];
}

export interface SummarizeGpuFramesOptions {
  readonly wallFrames?: readonly number[];
  readonly queueSyncMs?: readonly number[];
  readonly hiZNearActive?: boolean;
  readonly hiZOcclusionActive?: boolean;
}

export interface GpuFramesSummary {
  readonly frameCount: number;
  readonly timingSource: 'timestamp-query' | 'queue-sync-wall';
  readonly ssilvbTraceMs: number;
  readonly ssilvbTemporalMs: number;
  readonly ssilvbBlurHMs: number;
  readonly ssilvbBlurVMs: number;
  readonly ssilvbTotalMs: number;
  readonly legacyAoMs: number;
  readonly scenePassMs: number;
  readonly prePassMs: number;
  readonly hiZNearMs: number;
  readonly hiZFarCullMs: number;
  readonly prevHdrMs: number;
  readonly ssrMs: number;
  readonly taaMs: number;
  readonly swapchainMs: number;
  readonly totalPassMs: number;
  readonly spanMs: number;
  readonly wallMs: number;
  readonly p95TotalPassMs: number;
  readonly p95SsilvbTotalMs: number;
}

export function summarizeGpuFrames(
  frames: readonly GpuFrameSample[],
  options?: SummarizeGpuFramesOptions,
): GpuFramesSummary;
