/**
 * Facet optical codec (spec §7) and the optical transfer flows (spec §6.5–6.6).
 */
export * from "./types";
export { DEFAULT_QR_STREAM, QR_HOLDS, QR_PROFILES, T0_MAX_SYMBOL, describeQrStream, isDefaultQrStream, qrStreamSetting, type QrStreamSetting, TIERS, TIER_REQUIREMENTS, chooseTier, isT0SymbolSize, planStreamOti, type TierSpec, type TierRequirement } from "./tiers";
export { FacetSender, type FacetSenderOptions } from "./sender";
export { FacetReceiver, type FacetReceiverOptions } from "./receiver";
export {
  createReverseKeyOffer,
  prepareAirgapStream,
  prepareBroadcastStream,
  airgapReceiverSas,
  openOpticalEnvelope,
  opticalModemSetting,
  OpticalError,
  type BroadcastPublisher,
  type OpticalModem,
  type OpticalSource,
  type QrStreamOptions,
  type OpenedOptical,
} from "./optical";
export { qrFrameBytes, qrFrameText, QR_FRAME_BYTES, QR_VERSION } from "./qr";
export { base45Decode, base45Encode } from "./base45";
export {
  BENCHMARK_SIZES,
  BenchmarkMeter,
  benchmarkFileName,
  benchmarkPayload,
  formatBenchmarkReport,
  parseBenchmarkFileName,
  prepareBenchmarkStream,
  type BenchmarkReport,
  type BenchmarkStage,
  type BenchmarkStream,
} from "./bench";
export { BrightnessGate, LossEstimator, RATE_LADDER, ReceiverRateController, TORCH_DONE_MS, TORCH_GAP_MS, TORCH_PULSE_MS, TorchDecoder, TorchPlayer, adaptQrRate, rateIndex, torchSchedule, type QrRate, type TorchMessage, type TorchStep } from "./backchannel";
export { BACKGROUND as FACET_BACKGROUND, PALETTE_8 as FACET_PALETTE } from "./palette";
export { NATIVE_ABI_VERSION, NativeGridDecoder, loadNativeDecoder, type GridFrameDecoder, type NativeDecoderFactory, type NativeExports, type NativePixelFormat } from "./native";
export {
  PATCH_GRID_N,
  PATCH_ROWS,
  PATCH_COLS,
  TOTAL_PATCHES,
  PATCH_CELLS,
  PATCH_PAYLOAD_BYTES,
  PATCH_HEADER_BYTES,
  MIN_PATCH_CONTRAST,
  encodePatchBits,
  renderPatchField,
  decodePatchField,
  rawToRgba,
  getPatchBounds,
  type PatchPacket,
  type PatchDecodeResult,
  type PatchBounds,
} from "./patch-modem";
export {
  PatchSender,
  PatchReceiver,
  type PatchStreamProgress,
} from "./patch-stream";
export {
  twoCellMatrix,
  twoCellObservation,
  twoCellSeparationSquared,
  twoCellCodebookSeparations,
  binaryEntropy,
  fanoMutualInformationBound,
  calculateGmi,
  calculateGmiForS,
  evaluateRateLedger,
  certificationSampleSize,
  exactLowerConfidenceBound,
  type RateLedgerInput,
  type RateLedgerResult,
} from "./identifiability";
export {
  OpticalChannelSimulator,
  type OpticalSimulatorOptions,
  type SimulatedCapture,
} from "./optical-channel-sim";
export {
  BASIS_TILE_SIZE,
  BASIS_CODEBOOK,
  generateSeparableBasisCodebook,
  projectDisplayAlphabet,
  encodeLearnedPatchBits,
  renderLearnedPatchField,
  type ModulationAlphabet,
  type LearnedEncoderOptions,
} from "./learned-encoder";
export {
  LEARNED_PAYLOAD_BYTES,
  EQUALIZER_GAINS,
  PREDICTED_BLUR_SIGMAS,
  predictedRecoveredBytes,
  decodeLearnedCell,
} from "./learned-waveform";
export {
  HALO_CELLS,
  SpatiotemporalNeuralEqualizer,
  ProbabilisticLearnedReceiver,
  type LearnedReceiverOptions,
  type SoftPacketResult,
  type LearnedDecodeResult,
} from "./learned-receiver";
export {
  BASELINE_SPECS,
  applyWienerFilter,
  applyBilateralFilter,
  evaluateBaseline,
  type BaselineId,
  type BaselineSpec,
  type BaselineResult,
} from "./baseline-ladder";
export {
  LearnedTransferSender,
  LearnedTransferReceiver,
} from "./learned-transfer";
export {
  runExperimentABlurSweep,
  runExperimentBGlareSweep,
  runExperimentCDeadlineSimulation,
  runActualTransferBenchmark,
  runActualTransferSweep,
  type BlurSweepPoint,
  type GlareSweepPoint,
  type DeadlineSimulationResult,
  type ActualTransferOptions,
  type ActualTransferResult,
} from "./learned-bench";

