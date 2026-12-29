import path from "node:path";
import type { AssetInfo, BgmTrack, MixCombination, MixProjectConfig, SegmentSlot } from "../../src/shared/types.js";
import { safeName } from "../utils/path.js";

export const CURRENT_COMBINATION_ALGORITHM_VERSION = 5;

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

// The preceding tuple repeats every P rows. Advancing by P visits n/gcd(P,n)
// candidates, then shifting at lcm(P,n) visits the next residue class. Every
// shift falls on a full n-row boundary, so even a truncated run stays balanced.
function balancedIndex(index: number, size: number, period: number, position = 0): number {
  if (size === 1) return 0;
  if (position >= 2 && period > size && period % size === 0) {
    // Each size-row block remains a permutation. Within a period, vary
    // the phase to avoid locking a later slot to the opening. Across
    // periods, keep the same phase for each preceding tuple and rotate by 1.
    const block = Math.floor((index % period) / size) % size;
    const stride = 1 + (position - 1) % (size - 1);
    const phase = block * stride + Math.floor(block / (size / gcd(size, stride)));
    return (index + phase + Math.floor(index / period)) % size;
  }
  if (period > index) return index % size;
  const classes = gcd(period, size);
  const cycle = (period / classes) * size;
  return (index + Math.floor(index / cycle) % classes) % size;
}

// Only depend on candidate order: desktop paths change after transfer to Linux.
function orderAssets(assets: AssetInfo[], seed: number, dimension: number, first?: number): AssetInfo[] {
  if (!seed || assets.length < 2) return assets;
  const result = [...assets];
  let state = (Math.imul(seed, 0x85ebca6b) ^ Math.imul(dimension + 1, 0x9e3779b9)) >>> 0;
  const begin = first === undefined ? 0 : 1;
  if (first !== undefined) [result[0], result[first]] = [result[first], result[0]];
  for (let i = result.length - 1; i > begin; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = begin + Math.floor((state / 0x100000000) * (i - begin + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function createCombinations(
  slots: SegmentSlot[],
  bgmAssets: AssetInfo[],
  outputDir: string,
  maxCombinations = Number.POSITIVE_INFINITY,
  outputNamePattern = "",
  bgmTracks: BgmTrack[] = [],
  algorithmVersion = CURRENT_COMBINATION_ALGORITHM_VERSION,
  options: Pick<MixProjectConfig, "combinationMode" | "combinationSeed"> = {}
): MixCombination[] {
  if (slots.length === 0 || slots.some((slot) => slot.assets.length === 0)) {
    return [];
  }

  const balanced = algorithmVersion >= 5;
  const seed = balanced && Number.isSafeInteger(options.combinationSeed) ? Math.max(0, options.combinationSeed ?? 0) : 0;
  // Cycle the first preview through the full grid, including tiny 2x2 projects.
  let firstTuple = seed;
  const sortedSlots = [...slots].sort((left, right) => left.sortOrder - right.sortOrder)
    .map((slot, i) => {
      const first = firstTuple % slot.assets.length;
      firstTuple = Math.floor(firstTuple / slot.assets.length);
      return { ...slot, assets: orderAssets(slot.assets, seed, i, first) };
    });
  const tracks = (bgmTracks.length ? bgmTracks : bgmAssets.length ? [legacyTrack(bgmAssets)] : [])
    .filter((track) => track.assets.length > 0)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((track, i) => ({ ...track, assets: orderAssets(track.assets, seed, sortedSlots.length + i) }));
  const openings = sortedSlots[0].assets.length;
  const compareOpenings = balanced && options.combinationMode === "opening";
  const limit = Math.max(0, Math.floor(maxCombinations));
  const total = sortedSlots.reduce((product, slot) => product * slot.assets.length, 1);
  const count = Math.min(total, limit);
  const combinations: MixCombination[] = [];

  for (let index = 0; index < count; index += 1) {
    const slotAssets: Record<string, AssetInfo> = {};
    let lowerSlotCombinations = 1;

    const group = compareOpenings ? Math.floor(index / openings) : index;
    for (const [position, slot] of sortedSlots.entries()) {
      const size = slot.assets.length;
      if (compareOpenings && position === 0) {
        slotAssets[slot.name] = slot.assets[index % openings];
        continue;
      }
      const assetIndex = balanced
        ? balancedIndex(group, size, lowerSlotCombinations, compareOpenings ? position - 1 : position)
        : (Math.floor(index / lowerSlotCombinations) + (algorithmVersion >= 4 ? index % lowerSlotCombinations : 0)) % size;
      slotAssets[slot.name] = slot.assets[assetIndex];
      lowerSlotCombinations *= size;
    }

    const id = `mix_${String(index + 1).padStart(4, "0")}`;
    const sequence = sortedSlots
      .map((slot) => safeName(path.parse(slotAssets[slot.name].name).name))
      .join("__");
    const customBase = buildOutputBaseName(outputNamePattern, index);
    const fileBase = customBase || `${id}__${sequence || "untitled"}`;
    const selectedBgmTracks = tracks.map((track, trackIndex) => {
      const size = track.assets.length;
      const anchor = compareOpenings ? sortedSlots[1]?.assets.length ?? 1 : openings;
      // Alternate the phase after a complete opening/music grid. This also
      // avoids keeping two equally sized music tracks paired for the whole run.
      const phase = Math.floor(group / (anchor * size)) * (trackIndex + 1);
      const choice = balanced ? (balancedIndex(group, size, anchor) + phase) % size : index % size;
      return { id: track.id, name: track.name, asset: track.assets[choice], range: track.range };
    });

    combinations.push({
      id,
      index,
      slotAssets,
      bgm: selectedBgmTracks[0]?.asset,
      bgmTracks: selectedBgmTracks,
      targetVideoPath: path.join(outputDir, "videos", `${fileBase}.mp4`),
      targetDraftPath: path.join(outputDir, "jianying-drafts", fileBase)
    });
  }

  return combinations;
}

function legacyTrack(assets: AssetInfo[]): BgmTrack {
  return {
    id: "bgm_1",
    name: "BGM 1",
    assets,
    range: {
      fadeInSeconds: 0,
      fadeOutSeconds: 2
    },
    sortOrder: 0
  };
}

export function buildOutputBaseName(pattern: string | undefined, index: number): string {
  const base = safeName((pattern ?? "").trim());
  if (!base) {
    return "";
  }
  return `${base}_${String(index + 1).padStart(3, "0")}`;
}
