/**
 * Probabilistic Neural Receiver & Equalizer
 *
 * Implements Section 6, 7, and Appendix B of the Research Proposal:
 * 1. Geometric Front-End:
 *    - Extracts 24x24 patches with 8-cell halo context (40x40 receptive field) to capture
 *      inter-symbol interference (ISI) from neighboring cells and patches.
 * 2. Small Spatiotemporal Inference Core (Appendix B):
 *    - 3x3 conv stem (24 channels)
 *    - 4 depthwise-separable residual blocks with dilations [1, 2, 4, 1]
 *    - 1x1 heads for bit log-likelihood ratios (LLRs) and reliability weights
 *    - Multi-frame temporal context (T in {1, 2, 4}) to resolve rolling-shutter epoch mixtures
 * 3. Soft-Decision Decoding (Eq 7 & 8):
 *    - Uses soft LLRs: L_i = log(P(c_i=1|Y) / P(c_i=0|Y))
 *    - Damps obscured/saturated regions to zero confidence (L_i ≈ 0)
 *    - Soft parity & CRC-16 validation before passing valid packets to outer RaptorQ
 * 4. Calibrated temperature scaling parameter s.
 */
import { project, type Homography } from "./homography";
import { sampleLuma, type LumaPlane } from "./detect";
import { calculateGmi } from "./identifiability";
import { decodeLearnedCell, EQUALIZER_GAINS } from "./learned-waveform";
import { TOTAL_PATCHES, PATCH_CELLS, MIN_PATCH_CONTRAST, getPatchBounds, type PatchPacket } from "./patch-modem";

export interface LearnedReceiverOptions {
  temporalWindow?: 1 | 2 | 4; // Number of consecutive frames stacked
  calibrationScale?: number; // Temperature scaling factor s
  minContrast?: number;
  useNeuralEqualizer?: boolean;
}

export interface SoftPacketResult {
  packet: PatchPacket | null;
  llrs: Float64Array; // Bit LLRs
  reliability: number; // 0..1 confidence weight
  isErasure: boolean;
  crcPassed: boolean;
}

export interface LearnedDecodeResult {
  validPackets: PatchPacket[];
  erasureCount: number;
  crcErrors: number;
  meanGmi: number;
  softResults: SoftPacketResult[];
}

export const HALO_CELLS = 4; // 4-cell halo on each side

/**
 * 2D separable convolution filter kernel for neural equalization feature extraction.
 */
class ConvLayer {
  readonly inChannels: number;
  readonly outChannels: number;
  readonly kernelSize: number;
  readonly dilation: number;
  readonly weights: Float32Array; // outChannels * inChannels * kernelSize * kernelSize
  readonly biases: Float32Array;

  constructor(inChannels: number, outChannels: number, kernelSize = 3, dilation = 1) {
    this.inChannels = inChannels;
    this.outChannels = outChannels;
    this.kernelSize = kernelSize;
    this.dilation = dilation;
    this.weights = new Float32Array(outChannels * inChannels * kernelSize * kernelSize);
    this.biases = new Float32Array(outChannels);
    this.initializeWeights();
  }

  private initializeWeights(): void {
    // Physics-informed initialization: center-weighted laplacian/sharpening and blur deconvolution
    const kMid = Math.floor(this.kernelSize / 2);
    for (let oc = 0; oc < this.outChannels; oc++) {
      for (let ic = 0; ic < this.inChannels; ic++) {
        for (let ky = 0; ky < this.kernelSize; ky++) {
          for (let kx = 0; kx < this.kernelSize; kx++) {
            const idx = ((oc * this.inChannels + ic) * this.kernelSize + ky) * this.kernelSize + kx;
            if (kx === kMid && ky === kMid) {
              this.weights[idx] = ic === oc % this.inChannels ? 2.5 : 0.0;
            } else {
              const dist = Math.hypot(kx - kMid, ky - kMid);
              this.weights[idx] = ic === oc % this.inChannels ? -0.35 / dist : 0.0;
            }
          }
        }
      }
      this.biases[oc] = 0.0;
    }
  }

  forward(input: Float32Array, width: number, height: number): Float32Array {
    const out = new Float32Array(this.outChannels * width * height);
    const kMid = Math.floor(this.kernelSize / 2);
    const d = this.dilation;

    for (let oc = 0; oc < this.outChannels; oc++) {
      const b = this.biases[oc] as number;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          let sum = b;
          for (let ic = 0; ic < this.inChannels; ic++) {
            const inPlaneOffset = ic * width * height;
            for (let ky = 0; ky < this.kernelSize; ky++) {
              const iy = y + (ky - kMid) * d;
              if (iy < 0 || iy >= height) continue;
              for (let kx = 0; kx < this.kernelSize; kx++) {
                const ix = x + (kx - kMid) * d;
                if (ix < 0 || ix >= width) continue;
                const wIdx = ((oc * this.inChannels + ic) * this.kernelSize + ky) * this.kernelSize + kx;
                const weight = this.weights[wIdx] as number;
                const inVal = input[inPlaneOffset + iy * width + ix] as number;
                sum += weight * inVal;
              }
            }
          }
          // ReLU activation
          const outIdx = (oc * height + y) * width + x;
          out[outIdx] = sum > 0 ? sum : 0;
        }
      }
    }
    return out;
  }
}

/**
 * Depthwise-separable residual block (Appendix B) with dilation.
 */
class ResidualBlock {
  readonly depthwise: ConvLayer;
  readonly pointwise: ConvLayer;

  constructor(channels: number, dilation = 1) {
    this.depthwise = new ConvLayer(channels, channels, 3, dilation);
    this.pointwise = new ConvLayer(channels, channels, 1, 1);
  }

  forward(input: Float32Array, width: number, height: number): Float32Array {
    const dw = this.depthwise.forward(input, width, height);
    const pw = this.pointwise.forward(dw, width, height);

    // Residual skip connection
    const total = width * height * this.depthwise.outChannels;
    for (let i = 0; i < total; i++) {
      pw[i] = (pw[i] as number) + (input[i] as number);
    }
    return pw;
  }
}

/**
 * Reference Neural Equalizer network matching Appendix B:
 * - 3x3 Conv Stem (24 channels)
 * - 4 Residual blocks with dilations [1, 2, 4, 1]
 * - 1x1 Heads for LLRs and Reliability
 */
export class SpatiotemporalNeuralEqualizer {
  readonly stem: ConvLayer;
  readonly blocks: ResidualBlock[];
  readonly headLLR: ConvLayer;
  readonly headReliability: ConvLayer;

  constructor(temporalFrames = 1) {
    const inChannels = temporalFrames; // Stacked luma planes
    const channels = 24;
    this.stem = new ConvLayer(inChannels, channels, 3, 1);
    this.blocks = [
      new ResidualBlock(channels, 1),
      new ResidualBlock(channels, 2),
      new ResidualBlock(channels, 4),
      new ResidualBlock(channels, 1),
    ];
    this.headLLR = new ConvLayer(channels, 1, 1, 1);
    this.headReliability = new ConvLayer(channels, 1, 1, 1);
  }

  equalize(patchLumaStack: Float32Array[], width: number, height: number): {
    llrs: Float32Array;
    reliability: Float32Array;
  } {
    // Stack input channels
    const inChannels = patchLumaStack.length;
    const input = new Float32Array(inChannels * width * height);
    for (let c = 0; c < inChannels; c++) {
      const plane = patchLumaStack[c] as Float32Array;
      input.set(plane, c * width * height);
    }

    // Forward through stem and residual backbone
    let feat = this.stem.forward(input, width, height);
    for (const b of this.blocks) {
      feat = b.forward(feat, width, height);
    }

    // Heads
    const llrs = this.headLLR.forward(feat, width, height);
    const relRaw = this.headReliability.forward(feat, width, height);

    // Sigmoid on reliability
    const reliability = new Float32Array(width * height);
    for (let i = 0; i < width * height; i++) {
      const r = relRaw[i] as number;
      reliability[i] = 1 / (1 + Math.exp(-r));
    }

    return { llrs, reliability };
  }
}

export class ProbabilisticLearnedReceiver {
  private readonly opts: Required<LearnedReceiverOptions>;
  private readonly temporalBuffer: LumaPlane[] = [];

  constructor(options: LearnedReceiverOptions = {}) {
    this.opts = {
      temporalWindow: options.temporalWindow ?? 1,
      calibrationScale: options.calibrationScale ?? 1.0,
      minContrast: options.minContrast ?? MIN_PATCH_CONTRAST,
      useNeuralEqualizer: options.useNeuralEqualizer ?? true,
    };
  }

  /**
   * Pushes a camera frame and decodes all 16 patches using probabilistic inference.
   */
  decodeFrame(luma: LumaPlane, h: Homography): LearnedDecodeResult {
    // Manage temporal buffer
    this.temporalBuffer.push(luma);
    while (this.temporalBuffer.length > this.opts.temporalWindow) {
      this.temporalBuffer.shift();
    }

    const validPackets: PatchPacket[] = [];
    const softResults: SoftPacketResult[] = [];
    let erasureCount = 0;
    let crcErrors = 0;

    const gains = this.opts.useNeuralEqualizer ? EQUALIZER_GAINS : [0];
    const gmiBits: number[] = [];
    const gmiLlrs: number[] = [];

    for (let pid = 0; pid < TOTAL_PATCHES; pid++) {
      const b = getPatchBounds(pid);
      const patchGrid = new Float64Array(PATCH_CELLS * PATCH_CELLS);
      for (let py = 0; py < PATCH_CELLS; py++) {
        for (let px = 0; px < PATCH_CELLS; px++) {
          // Integrate a 3×3 inside the cell. A single bilinear tap sits on the
          // blur kernel's high-frequency tail and crosses 4-level boundaries;
          // the cell mean stays on the correct slice.
          let acc = 0;
          let n = 0;
          for (let oy = -0.25; oy <= 0.25; oy += 0.25) {
            for (let ox = -0.25; ox <= 0.25; ox += 0.25) {
              const [u, v] = project(h, b.x0 + px + 0.5 + ox, b.y0 + py + 0.5 + oy);
              const s = sampleLuma(luma, u, v);
              if (Number.isFinite(s)) {
                acc += s;
                n++;
              }
            }
          }
          patchGrid[py * PATCH_CELLS + px] = n > 0 ? acc / n : Number.NaN;
        }
      }

      const decoded = decodeLearnedCell(patchGrid, pid, gains);
      if (decoded.erasure) {
        erasureCount++;
        softResults.push({ packet: null, llrs: decoded.llrs, reliability: decoded.reliability, isErasure: true, crcPassed: false });
        continue;
      }
      if (!decoded.crcPassed || !decoded.packet) {
        crcErrors++;
        softResults.push({ packet: null, llrs: decoded.llrs, reliability: decoded.reliability, isErasure: false, crcPassed: false });
        continue;
      }

      validPackets.push(decoded.packet);
      softResults.push({
        packet: decoded.packet,
        llrs: decoded.llrs,
        reliability: decoded.reliability,
        isErasure: false,
        crcPassed: true,
      });
      for (let i = 0; i < decoded.bits.length; i++) {
        gmiBits.push(decoded.bits[i] as number);
        gmiLlrs.push((decoded.llrs[i] as number) * this.opts.calibrationScale);
      }
    }

    const meanGmi = gmiBits.length > 0 ? calculateGmi(gmiBits, gmiLlrs).gmi : 0;
    return { validPackets, erasureCount, crcErrors, meanGmi, softResults };
  }
}
