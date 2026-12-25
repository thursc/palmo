import { createHash, randomBytes } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";

import { buildShellCommand } from "../adb/escape.js";
import {
  resolveDevice,
  type AdbTransport,
  type ShellExecOptions,
} from "../adb/transport.js";
import { assertUiAllowed } from "../guard/guard.js";
import { PalmoError } from "../types.js";
import {
  isUiDriver,
  type CaptureFramePngOptions,
  type ScrcpySessionManager,
  type UiDriver,
} from "./scrcpy.js";
import { resolveUiAccessOptions, type UiGuardOptions } from "./snapshot.js";

export const DEFAULT_SCREENSHOT_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_SCREENSHOT_MAX_DIMENSION = 1280;

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR_MIN_BYTES = 24;
const MAX_PNG_EDGE = 16_384;
const MAX_PNG_PIXELS = 64_000_000;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export interface CaptureScreenshotOptions {
  readonly guardOptions?: UiGuardOptions;
  readonly outputPath?: string;
  readonly includeBase64?: boolean;
  readonly maxDimension?: number;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly driver?: UiDriver;
  readonly scrcpyManager?: ScrcpySessionManager;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ScreenshotResult {
  readonly serial: string;
  readonly driver: "adb" | "scrcpy";
  readonly mimeType: "image/png";
  readonly byteLength: number;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly resized: boolean;
  readonly capturedAt: string;
  readonly outputPath: string | null;
  readonly base64?: string;
}

export interface ResizedPngResult {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly resized: boolean;
}

interface DecodedPngStructure {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly compressionMethod: number;
  readonly filterMethod: number;
  readonly interlaceMethod: number;
  readonly idatChunks: readonly Uint8Array[];
  readonly palette: Uint8Array | null;
  readonly transparency: Uint8Array | null;
}

function crc32(parts: readonly Uint8Array[]): number {
  let crc = 0xffffffff;
  for (const part of parts) {
    for (let i = 0; i < part.byteLength; i += 1) {
      const byte = part[i] ?? 0;
      const entry = CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0;
      crc = entry ^ (crc >>> 8);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildPngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new Uint8Array([
    type.charCodeAt(0),
    type.charCodeAt(1),
    type.charCodeAt(2),
    type.charCodeAt(3),
  ]);
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength, false);
  chunk.set(typeBytes, 4);
  chunk.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32([typeBytes, data]), false);
  return chunk;
}

export function encodePng(
  width: number,
  height: number,
  channels: 1 | 2 | 3 | 4,
  pixels: Uint8Array,
): Uint8Array {
  const colorType =
    channels === 4 ? 6 : channels === 3 ? 2 : channels === 2 ? 4 : 0;
  const rowBytes = width * channels;
  const rawScanlines = new Uint8Array(height * (1 + rowBytes));

  for (let y = 0; y < height; y += 1) {
    const destRowOffset = y * (1 + rowBytes);
    rawScanlines[destRowOffset] = 0; // Filter type 0 (None)
    const srcRowOffset = y * rowBytes;
    rawScanlines.set(pixels.subarray(srcRowOffset, srcRowOffset + rowBytes), destRowOffset + 1);
  }

  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = colorType;
  ihdrData[10] = 0; // deflate compression
  ihdrData[11] = 0; // adaptive filtering
  ihdrData[12] = 0; // non-interlaced

  const compressed = deflateSync(rawScanlines, { level: 6 });
  const ihdrChunk = buildPngChunk("IHDR", ihdrData);
  const idatChunk = buildPngChunk(
    "IDAT",
    new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength),
  );
  const iendChunk = buildPngChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(
    PNG_MAGIC.byteLength + ihdrChunk.byteLength + idatChunk.byteLength + iendChunk.byteLength,
  );
  let offset = 0;
  out.set(PNG_MAGIC, offset);
  offset += PNG_MAGIC.byteLength;
  out.set(ihdrChunk, offset);
  offset += ihdrChunk.byteLength;
  out.set(idatChunk, offset);
  offset += idatChunk.byteLength;
  out.set(iendChunk, offset);
  return out;
}

export function hasPngMagicHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.byteLength) {
    return false;
  }
  for (let i = 0; i < PNG_MAGIC.byteLength; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) {
      return false;
    }
  }
  return true;
}

export function parsePngDimensions(
  bytes: Uint8Array,
): { readonly width: number | null; readonly height: number | null } {
  if (bytes.byteLength < PNG_IHDR_MIN_BYTES || !hasPngMagicHeader(bytes)) {
    return { width: null, height: null };
  }

  const isIhdr =
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52;

  if (!isIhdr) {
    return { width: null, height: null };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunkLength = view.getUint32(8, false);
  if (chunkLength < 13) {
    return { width: null, height: null };
  }

  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);

  if (width <= 0 || height <= 0) {
    return { width: null, height: null };
  }

  return { width, height };
}

function parsePngStructure(bytes: Uint8Array): DecodedPngStructure {
  if (!hasPngMagicHeader(bytes)) {
    throw new PalmoError({
      code: "SCREENSHOT_FAILED",
      message: "Invalid PNG data (missing PNG magic header).",
      retryable: true,
    });
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = PNG_MAGIC.byteLength;
  let ihdr:
    | {
        width: number;
        height: number;
        bitDepth: number;
        colorType: number;
        compressionMethod: number;
        filterMethod: number;
        interlaceMethod: number;
      }
    | null = null;
  const idatChunks: Uint8Array[] = [];
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  let sawIend = false;

  while (offset < bytes.byteLength) {
    if (offset + 12 > bytes.byteLength) {
      throw new PalmoError({
        code: "SCREENSHOT_FAILED",
        message: "Truncated PNG chunk header.",
        retryable: true,
      });
    }

    const chunkLength = view.getUint32(offset, false);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLength;
    const chunkEnd = dataEnd + 4;

    if (chunkEnd > bytes.byteLength) {
      throw new PalmoError({
        code: "SCREENSHOT_FAILED",
        message: "Truncated PNG chunk payload.",
        retryable: true,
      });
    }

    const chunkType = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );
    const data = bytes.subarray(dataStart, dataEnd);

    if (ihdr === null) {
      if (chunkType !== "IHDR" || chunkLength !== 13) {
        throw new PalmoError({
          code: "SCREENSHOT_FAILED",
          message: "Invalid PNG: missing or malformed leading IHDR chunk.",
          retryable: true,
        });
      }
      const ihdrView = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const width = ihdrView.getUint32(0, false);
      const height = ihdrView.getUint32(4, false);
      if (
        width <= 0 ||
        height <= 0 ||
        width > MAX_PNG_EDGE ||
        height > MAX_PNG_EDGE ||
        width * height > MAX_PNG_PIXELS
      ) {
        throw new PalmoError({
          code: "SCREENSHOT_FAILED",
          message: `Unsupported or invalid PNG dimensions: ${width}x${height}.`,
          retryable: false,
        });
      }
      ihdr = {
        width,
        height,
        bitDepth: data[8] ?? 0,
        colorType: data[9] ?? 0,
        compressionMethod: data[10] ?? 0,
        filterMethod: data[11] ?? 0,
        interlaceMethod: data[12] ?? 0,
      };
    } else if (chunkType === "IDAT") {
      idatChunks.push(data);
    } else if (chunkType === "PLTE") {
      palette = data;
    } else if (chunkType === "tRNS") {
      transparency = data;
    } else if (chunkType === "IEND") {
      if (chunkLength !== 0) {
        throw new PalmoError({
          code: "SCREENSHOT_FAILED",
          message: "Invalid PNG: malformed IEND chunk length.",
          retryable: true,
        });
      }
      sawIend = true;
      break;
    }

    offset = chunkEnd;
  }

  if (ihdr === null || !sawIend || idatChunks.length === 0) {
    throw new PalmoError({
      code: "SCREENSHOT_FAILED",
      message: "Incomplete PNG image (missing IHDR, IDAT, or IEND).",
      retryable: true,
    });
  }

  return {
    ...ihdr,
    idatChunks,
    palette,
    transparency,
  };
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) {
    return a;
  }
  if (pb <= pc) {
    return b;
  }
  return c;
}

function channelsForColorType(colorType: number): 1 | 2 | 3 | 4 | null {
  switch (colorType) {
    case 0:
      return 1; // Grayscale
    case 2:
      return 3; // RGB
    case 3:
      return 1; // Indexed palette (expanded after unfilter)
    case 4:
      return 2; // Grayscale + Alpha
    case 6:
      return 4; // RGBA
    default:
      return null;
  }
}

function decodePngPixels(
  png: DecodedPngStructure,
): { readonly channels: 1 | 2 | 3 | 4; readonly pixels: Uint8Array } {
  if (
    png.bitDepth !== 8 ||
    png.compressionMethod !== 0 ||
    png.filterMethod !== 0 ||
    png.interlaceMethod !== 0
  ) {
    throw new PalmoError({
      code: "SCREENSHOT_FAILED",
      message: `Unsupported PNG encoding (bitDepth=${png.bitDepth}, interlace=${png.interlaceMethod}) for resizing.`,
      retryable: false,
    });
  }

  const rawChannels = channelsForColorType(png.colorType);
  if (rawChannels === null) {
    throw new PalmoError({
      code: "SCREENSHOT_FAILED",
      message: `Unsupported PNG colorType=${png.colorType} for resizing.`,
      retryable: false,
    });
  }

  const totalCompressed = png.idatChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const compressed = new Uint8Array(totalCompressed);
  let copyOffset = 0;
  for (const chunk of png.idatChunks) {
    compressed.set(chunk, copyOffset);
    copyOffset += chunk.byteLength;
  }

  const rowBytes = png.width * rawChannels;
  const expectedRawLength = png.height * (1 + rowBytes);

  let rawScanlines: Buffer;
  try {
    rawScanlines = inflateSync(compressed, { maxOutputLength: expectedRawLength + 1024 });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "SCREENSHOT_FAILED",
      message: `Failed to decompress PNG image data: ${detail}`,
      retryable: true,
    });
  }

  if (rawScanlines.byteLength < expectedRawLength) {
    throw new PalmoError({
      code: "SCREENSHOT_FAILED",
      message: "Corrupted PNG image: decompressed scanline data is truncated.",
      retryable: true,
    });
  }

  const reconstructed = new Uint8Array(png.height * rowBytes);
  const bpp = rawChannels;

  for (let y = 0; y < png.height; y += 1) {
    const srcRow = y * (1 + rowBytes);
    const filterType = rawScanlines[srcRow] ?? 0;
    const dstRow = y * rowBytes;
    const prevRow = (y - 1) * rowBytes;

    for (let x = 0; x < rowBytes; x += 1) {
      const rawVal = rawScanlines[srcRow + 1 + x] ?? 0;
      const a = x >= bpp ? (reconstructed[dstRow + x - bpp] ?? 0) : 0;
      const b = y > 0 ? (reconstructed[prevRow + x] ?? 0) : 0;
      const c = x >= bpp && y > 0 ? (reconstructed[prevRow + x - bpp] ?? 0) : 0;

      let recon: number;
      switch (filterType) {
        case 0:
          recon = rawVal;
          break;
        case 1:
          recon = (rawVal + a) & 0xff;
          break;
        case 2:
          recon = (rawVal + b) & 0xff;
          break;
        case 3:
          recon = (rawVal + ((a + b) >>> 1)) & 0xff;
          break;
        case 4:
          recon = (rawVal + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          throw new PalmoError({
            code: "SCREENSHOT_FAILED",
            message: `Invalid PNG scanline filter type ${filterType}.`,
            retryable: true,
          });
      }
      reconstructed[dstRow + x] = recon;
    }
  }

  if (png.colorType === 3) {
    if (png.palette === null || png.palette.byteLength < 3) {
      throw new PalmoError({
        code: "SCREENSHOT_FAILED",
        message: "Indexed PNG is missing a valid PLTE palette chunk.",
        retryable: true,
      });
    }
    const paletteEntries = Math.floor(png.palette.byteLength / 3);
    const hasAlpha = png.transparency !== null && png.transparency.byteLength > 0;
    const outChannels: 3 | 4 = hasAlpha ? 4 : 3;
    const expanded = new Uint8Array(png.width * png.height * outChannels);
    for (let idx = 0; idx < reconstructed.byteLength; idx += 1) {
      const pIdx = reconstructed[idx] ?? 0;
      if (pIdx >= paletteEntries) {
        throw new PalmoError({
          code: "SCREENSHOT_FAILED",
          message: `Indexed PNG pixel references out-of-range palette index ${pIdx}.`,
          retryable: true,
        });
      }
      const outPos = idx * outChannels;
      expanded[outPos] = png.palette[pIdx * 3] ?? 0;
      expanded[outPos + 1] = png.palette[pIdx * 3 + 1] ?? 0;
      expanded[outPos + 2] = png.palette[pIdx * 3 + 2] ?? 0;
      if (hasAlpha) {
        expanded[outPos + 3] = png.transparency?.[pIdx] ?? 255;
      }
    }
    return { channels: outChannels, pixels: expanded };
  }

  return { channels: rawChannels, pixels: reconstructed };
}

function resampleBilinear(
  src: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
  channels: 1 | 2 | 3 | 4,
): Uint8Array {
  const dst = new Uint8Array(dstWidth * dstHeight * channels);
  const scaleX = srcWidth / dstWidth;
  const scaleY = srcHeight / dstHeight;

  for (let dy = 0; dy < dstHeight; dy += 1) {
    const sy = Math.min(srcHeight - 1, Math.max(0, (dy + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(srcHeight - 1, y0 + 1);
    const wy = sy - y0;
    const invWy = 1 - wy;
    const row0 = y0 * srcWidth * channels;
    const row1 = y1 * srcWidth * channels;
    const dstRow = dy * dstWidth * channels;

    for (let dx = 0; dx < dstWidth; dx += 1) {
      const sx = Math.min(srcWidth - 1, Math.max(0, (dx + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(srcWidth - 1, x0 + 1);
      const wx = sx - x0;
      const invWx = 1 - wx;

      const idx00 = row0 + x0 * channels;
      const idx10 = row0 + x1 * channels;
      const idx01 = row1 + x0 * channels;
      const idx11 = row1 + x1 * channels;
      const dstIdx = dstRow + dx * channels;

      const w00 = invWx * invWy;
      const w10 = wx * invWy;
      const w01 = invWx * wy;
      const w11 = wx * wy;

      for (let c = 0; c < channels; c += 1) {
        const value =
          (src[idx00 + c] ?? 0) * w00 +
          (src[idx10 + c] ?? 0) * w10 +
          (src[idx01 + c] ?? 0) * w01 +
          (src[idx11 + c] ?? 0) * w11;
        dst[dstIdx + c] = Math.round(value);
      }
    }
  }

  return dst;
}

export function resizePngBuffer(
  bytes: Uint8Array,
  maxDimension = DEFAULT_SCREENSHOT_MAX_DIMENSION,
): ResizedPngResult {
  if (!Number.isInteger(maxDimension) || maxDimension < 1) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid screenshot maxDimension: ${String(maxDimension)}. Expected an integer >= 1.`,
      retryable: false,
    });
  }

  const png = parsePngStructure(bytes);
  const longestEdge = Math.max(png.width, png.height);

  if (longestEdge <= maxDimension) {
    return {
      bytes,
      width: png.width,
      height: png.height,
      originalWidth: png.width,
      originalHeight: png.height,
      resized: false,
    };
  }

  const scale = maxDimension / longestEdge;
  const targetWidth = Math.max(1, Math.round(png.width * scale));
  const targetHeight = Math.max(1, Math.round(png.height * scale));

  const decoded = decodePngPixels(png);
  const resizedPixels = resampleBilinear(
    decoded.pixels,
    png.width,
    png.height,
    targetWidth,
    targetHeight,
    decoded.channels,
  );
  const encodedBytes = encodePng(targetWidth, targetHeight, decoded.channels, resizedPixels);

  return {
    bytes: encodedBytes,
    width: targetWidth,
    height: targetHeight,
    originalWidth: png.width,
    originalHeight: png.height,
    resized: true,
  };
}

async function writeFileAtomically(targetPath: string, bytes: Uint8Array): Promise<void> {
  const dir = dirname(targetPath);
  const tempPath = `${targetPath}.${randomBytes(6).toString("hex")}.tmp`;

  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tempPath, bytes);
    await rename(tempPath, targetPath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "SCREENSHOT_WRITE_FAILED",
      message: `Failed to save screenshot to "${targetPath}": ${detail}`,
      retryable: false,
    });
  }
}

export async function captureScreenshot(
  transport: AdbTransport,
  serial?: string,
  options: CaptureScreenshotOptions = {},
): Promise<ScreenshotResult> {
  let resolvedOutputPath: string | null = null;
  if (options.outputPath !== undefined) {
    if (options.outputPath.trim().length === 0 || options.outputPath.includes("\0")) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: "Screenshot outputPath must be a non-empty path without NUL bytes.",
        retryable: false,
      });
    }
    resolvedOutputPath = resolve(options.outputPath);
  }

  const maxDimension = options.maxDimension ?? DEFAULT_SCREENSHOT_MAX_DIMENSION;
  if (!Number.isInteger(maxDimension) || maxDimension < 1) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid screenshot maxDimension: ${String(maxDimension)}. Expected an integer >= 1.`,
      retryable: false,
    });
  }

  if (
    options.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
  ) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid screenshot timeoutMs: ${String(options.timeoutMs)}.`,
      retryable: false,
    });
  }

  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_SCREENSHOT_MAX_BYTES;
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid screenshot maxOutputBytes: ${String(maxOutputBytes)}.`,
      retryable: false,
    });
  }

  const requestedDriver: UiDriver = options.driver ?? "auto";
  if (!isUiDriver(requestedDriver)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid screenshot driver "${String(requestedDriver)}". Expected "auto", "adb", or "scrcpy".`,
      retryable: false,
    });
  }

  let useScrcpy = false;
  if (requestedDriver === "scrcpy") {
    if (
      options.scrcpyManager === undefined ||
      !(await options.scrcpyManager.isAvailable(transport))
    ) {
      throw new PalmoError({
        code: "SCRCPY_UNAVAILABLE",
        message:
          'Screenshot driver "scrcpy" was requested, but scrcpy-server is unavailable. Run "palmo scrcpy sync" or set PALMO_SCRCPY_SERVER_PATH to a valid local scrcpy-server v3.x binary.',
        retryable: false,
      });
    }
    if (!(await options.scrcpyManager.isVideoAvailable(transport))) {
      throw new PalmoError({
        code: "FFMPEG_UNAVAILABLE",
        message:
          'Screenshot driver "scrcpy" requires ffmpeg to decode video frames. Install ffmpeg or set PALMO_FFMPEG_PATH.',
        retryable: false,
      });
    }
    useScrcpy = true;
  } else if (requestedDriver === "auto") {
    useScrcpy =
      options.scrcpyManager !== undefined &&
      (await options.scrcpyManager.isVideoAvailable(transport));
  }

  const accessOptions = resolveUiAccessOptions(options.guardOptions, options.env);
  const device = await resolveDevice(transport, serial, options.env ?? options.guardOptions?.env);

  if (!useScrcpy && typeof transport.shellBinary !== "function") {
    throw new PalmoError({
      code: "UNSUPPORTED_TRANSPORT",
      message: "Current ADB transport does not support binary shell output for screenshots.",
      retryable: false,
    });
  }

  const captureAdbRaw = async () => {
    if (typeof transport.shellBinary !== "function") {
      throw new PalmoError({
        code: "UNSUPPORTED_TRANSPORT",
        message: "Current ADB transport does not support binary shell output for screenshots.",
        retryable: false,
      });
    }
    const binaryOpts: ShellExecOptions =
      options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs, maxOutputBytes }
        : { maxOutputBytes };
    const cmd = buildShellCommand(["screencap", "-p"]);
    return transport.shellBinary(device.serial, cmd, binaryOpts);
  };

  const isStrictMode = accessOptions.mode === "strict";

  const captureScrcpyRaw = async (
    manager: ScrcpySessionManager,
    onPostFlightChecked: () => void,
  ): Promise<Uint8Array> => {
    const sessionOpts =
      options.timeoutMs !== undefined
        ? {
            requireVideo: true,
            retainIdleFrames: !isStrictMode,
            forceNewSession: isStrictMode,
            timeoutMs: options.timeoutMs,
          }
        : {
            requireVideo: true,
            retainIdleFrames: !isStrictMode,
            forceNewSession: isStrictMode,
          };

    const frameOpts: {
      timeoutMs?: number;
      requireFresh?: boolean;
      beforeDecode?: () => Promise<void>;
    } = {};
    if (options.timeoutMs !== undefined) {
      frameOpts.timeoutMs = options.timeoutMs;
    }
    if (isStrictMode) {
      frameOpts.requireFresh = true;
      frameOpts.beforeDecode = async () => {
        await assertUiAllowed(transport, device.serial, accessOptions);
        onPostFlightChecked();
      };
    }

    const runCapture = async (session: {
      readonly captureFramePng?: (opts?: CaptureFramePngOptions) => Promise<Uint8Array>;
    }): Promise<Uint8Array> => {
      if (typeof session.captureFramePng !== "function") {
        throw new PalmoError({
          code: "FFMPEG_UNAVAILABLE",
          message: "Active scrcpy session does not support video frame capture.",
          retryable: false,
        });
      }
      return session.captureFramePng(frameOpts);
    };

    const reused = !isStrictMode && manager.hasActiveVideoSession(device.serial);
    const session = await manager.getSession(transport, device.serial, sessionOpts);
    try {
      return await runCapture(session);
    } catch (error) {
      if (
        error instanceof PalmoError &&
        (error.code === "POLICY_BLOCKED" ||
          error.code === "INVALID_ARGUMENTS" ||
          error.code === "FFMPEG_UNAVAILABLE")
      ) {
        throw error;
      }
      await manager.invalidateSession(device.serial, session);
      if (
        reused &&
        (!(error instanceof PalmoError) || error.code === "SCRCPY_SESSION_ERROR")
      ) {
        const fresh = await manager.getSession(transport, device.serial, sessionOpts);
        try {
          return await runCapture(fresh);
        } catch (retryError) {
          if (retryError instanceof PalmoError && retryError.code === "POLICY_BLOCKED") {
            throw retryError;
          }
          await manager.invalidateSession(device.serial, fresh);
          if (retryError instanceof PalmoError) {
            throw retryError;
          }
          const detail =
            retryError instanceof Error ? retryError.message : String(retryError);
          throw new PalmoError({
            code: "SCRCPY_SESSION_ERROR",
            message: `scrcpy screenshot capture failed on device "${device.serial}": ${detail}`,
            retryable: true,
          });
        }
      }
      if (error instanceof PalmoError) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "SCRCPY_SESSION_ERROR",
        message: `scrcpy screenshot capture failed on device "${device.serial}": ${detail}`,
        retryable: true,
      });
    }
  };

  return transport.enqueue(device.serial, async () => {
    try {
      // Pre-flight guard before capturing framebuffer pixels or opening scrcpy.
      await assertUiAllowed(transport, device.serial, accessOptions);

      let actualDriver: "adb" | "scrcpy" = useScrcpy ? "scrcpy" : "adb";
      let postFlightChecked = false;
      let adbResult:
        | {
            readonly stdout: Uint8Array;
            readonly stderr?: string;
            readonly exitCode: number | null;
            readonly truncated: boolean;
          }
        | undefined;
      let scrcpyBytes: Uint8Array | undefined;

      if (useScrcpy && options.scrcpyManager !== undefined) {
        try {
          scrcpyBytes = await captureScrcpyRaw(options.scrcpyManager, () => {
            postFlightChecked = true;
          });
        } catch (error) {
          if (
            requestedDriver === "auto" &&
            error instanceof PalmoError &&
            (error.code === "SCRCPY_UNAVAILABLE" || error.code === "FFMPEG_UNAVAILABLE")
          ) {
            actualDriver = "adb";
            postFlightChecked = false;
            adbResult = await captureAdbRaw();
          } else {
            throw error;
          }
        }
      } else {
        adbResult = await captureAdbRaw();
      }

      // Post-flight TOCTOU guard in strict mode BEFORE validating, resizing, or writing any file to disk
      // (always re-run for ADB captures, including auto-fallback after scrcpy/ffmpeg failure).
      if (isStrictMode && (actualDriver === "adb" || !postFlightChecked)) {
        await assertUiAllowed(transport, device.serial, accessOptions);
      }

      let rawPngBytes: Uint8Array;
      if (actualDriver === "scrcpy") {
        if (scrcpyBytes === undefined) {
          throw new PalmoError({
            code: "SCREENSHOT_FAILED",
            message: `scrcpy screenshot capture returned no data on device "${device.serial}".`,
            retryable: true,
          });
        }
        if (scrcpyBytes.byteLength > maxOutputBytes) {
          throw new PalmoError({
            code: "SCREENSHOT_FAILED",
            message: `Screenshot exceeded maximum allowed size (${maxOutputBytes} bytes) and was rejected.`,
            retryable: false,
          });
        }
        if (!hasPngMagicHeader(scrcpyBytes)) {
          throw new PalmoError({
            code: "SCREENSHOT_FAILED",
            message: `Invalid PNG output from scrcpy on device "${device.serial}" (missing PNG magic header).`,
            retryable: true,
          });
        }
        rawPngBytes = scrcpyBytes;
      } else {
        const res = adbResult!;
        if (res.truncated) {
          throw new PalmoError({
            code: "SCREENSHOT_FAILED",
            message: `Screenshot exceeded maximum allowed size (${maxOutputBytes} bytes) and was truncated.`,
            retryable: false,
          });
        }

        if (res.exitCode !== null && res.exitCode !== 0) {
          const stderrDetail = res.stderr?.trim();
          const suffix =
            stderrDetail !== undefined && stderrDetail.length > 0 ? `: ${stderrDetail}` : "";
          throw new PalmoError({
            code: "SCREENSHOT_FAILED",
            message: `screencap -p failed on device "${device.serial}" (exit code ${res.exitCode})${suffix}`,
            retryable: true,
          });
        }

        if (!hasPngMagicHeader(res.stdout)) {
          throw new PalmoError({
            code: "SCREENSHOT_FAILED",
            message: `Invalid PNG output from screencap -p on device "${device.serial}" (missing PNG magic header).`,
            retryable: true,
          });
        }
        rawPngBytes = res.stdout;
      }

      // Validate full PNG structure and resize proportionally to maxDimension when oversized.
      const processed = resizePngBuffer(rawPngBytes, maxDimension);

      // Only write to disk after post-flight guard, PNG validation, and resizing succeed.
      if (resolvedOutputPath !== null) {
        await writeFileAtomically(resolvedOutputPath, processed.bytes);
      }

      const sha256 = createHash("sha256").update(processed.bytes).digest("hex");
      const shouldIncludeBase64 = options.includeBase64 ?? resolvedOutputPath === null;

      const result: {
        serial: string;
        driver: "adb" | "scrcpy";
        mimeType: "image/png";
        byteLength: number;
        sha256: string;
        width: number;
        height: number;
        originalWidth: number;
        originalHeight: number;
        resized: boolean;
        capturedAt: string;
        outputPath: string | null;
        base64?: string;
      } = {
        serial: device.serial,
        driver: actualDriver,
        mimeType: "image/png",
        byteLength: processed.bytes.byteLength,
        sha256,
        width: processed.width,
        height: processed.height,
        originalWidth: processed.originalWidth,
        originalHeight: processed.originalHeight,
        resized: processed.resized,
        capturedAt: new Date().toISOString(),
        outputPath: resolvedOutputPath,
      };

      if (shouldIncludeBase64) {
        result.base64 = Buffer.from(processed.bytes).toString("base64");
      }

      return result;
    } finally {
      // In strict mode, never leave a continuous scrcpy video stream active outside
      // the authorized screenshot operation.
      if (
        isStrictMode &&
        options.scrcpyManager !== undefined &&
        options.scrcpyManager.hasActiveVideoSession(device.serial)
      ) {
        await options.scrcpyManager.invalidateSession(device.serial);
      }
    }
  });
}
