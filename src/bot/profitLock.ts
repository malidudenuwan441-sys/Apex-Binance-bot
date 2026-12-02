import type { PositionSide, ProfitLockTier } from './types.ts';

export interface ProfitLockInput {
  side: PositionSide;
  entryPrice: number;
  peakPrice: number;
  currentTier: ProfitLockTier;
  stopLossPercent: number;
  trailingActivationPercent: number;
  trailingCallbackPercent: number;
  feePercentPerSide: number;
}

export interface ProfitLockStatus {
  tier: ProfitLockTier;
  peakGainPct: number;
  lockPrice: number | null;
  lockedGainPct: number | null;
  callbackPct: number | null;
  tierThresholdsPct: [number, number, number, number];
  nextTier: ProfitLockTier | null;
  nextTierArmPct: number | null;
  nextTierArmPrice: number | null;
}

export function computeProfitLock(input: ProfitLockInput): ProfitLockStatus {
  const {
    side,
    entryPrice,
    peakPrice,
    currentTier,
    stopLossPercent,
    trailingActivationPercent,
    trailingCallbackPercent,
    feePercentPerSide,
  } = input;

  const safeEntry = entryPrice > 0 ? entryPrice : 1;
  const atrEst = Math.max(0.18, stopLossPercent / 1.45);

  const t1Arm = Math.max(0.45, trailingActivationPercent);
  const t2Arm = Math.max(t1Arm * 1.40, atrEst * 2.2);
  const t3Arm = Math.max(t2Arm * 1.35, atrEst * 2.95);
  const t4Arm = Math.max(t3Arm * 1.30, atrEst * 3.7);
  const thresholds: [number, number, number, number] = [
    Number(t1Arm.toFixed(2)),
    Number(t2Arm.toFixed(2)),
    Number(t3Arm.toFixed(2)),
    Number(t4Arm.toFixed(2)),
  ];

  const rawPeakGainPct =
    entryPrice > 0
      ? side === 'SHORT'
        ? ((entryPrice - peakPrice) / entryPrice) * 100
        : ((peakPrice - entryPrice) / entryPrice) * 100
      : 0;
  const peakGainPct = Number(rawPeakGainPct.toFixed(6));

  let reachedTier: ProfitLockTier = 0;
  if (peakGainPct >= t4Arm) {
    reachedTier = 4;
  } else if (peakGainPct >= t3Arm) {
    reachedTier = 3;
  } else if (peakGainPct >= t2Arm) {
    reachedTier = 2;
  } else if (peakGainPct >= t1Arm) {
    reachedTier = 1;
  }

  const tier = Math.max(currentTier, reachedTier) as ProfitLockTier;
  const feeFloorPct = Math.max(0.18, feePercentPerSide * 2 + 0.14);

  let lockPrice: number | null = null;
  let callbackPct: number | null = null;

  if (tier >= 1 && entryPrice > 0) {
    let minRetainPct = feeFloorPct;
    if (tier === 1) {
      callbackPct = Math.max(0.22, trailingCallbackPercent * 0.88);
      minRetainPct = Math.max(feeFloorPct, peakGainPct * 0.64);
    } else if (tier === 2) {
      callbackPct = Math.max(0.16, trailingCallbackPercent * 0.75);
      minRetainPct = Math.max(feeFloorPct + 0.20, peakGainPct * 0.68);
    } else if (tier === 3) {
      callbackPct = Math.max(0.12, trailingCallbackPercent * 0.50);
      minRetainPct = Math.max(feeFloorPct + 0.42, peakGainPct * 0.78);
    } else {
      callbackPct = Math.max(0.09, trailingCallbackPercent * 0.35);
      minRetainPct = Math.max(feeFloorPct + 0.65, peakGainPct * 0.86);
    }

    lockPrice =
      side === 'SHORT'
        ? Math.min(
            entryPrice * (1 - minRetainPct / 100),
            peakPrice * (1 + callbackPct / 100)
          )
        : Math.max(
            entryPrice * (1 + minRetainPct / 100),
            peakPrice * (1 - callbackPct / 100)
          );
  }

  const lockedGainPct =
    lockPrice !== null && entryPrice > 0
      ? side === 'SHORT'
        ? ((safeEntry - lockPrice) / safeEntry) * 100
        : ((lockPrice - safeEntry) / safeEntry) * 100
      : null;

  let nextTier: ProfitLockTier | null = null;
  let nextTierArmPct: number | null = null;
  if (tier < 4) {
    nextTier = (tier + 1) as ProfitLockTier;
    nextTierArmPct = thresholds[nextTier - 1];
  }

  const nextTierArmPrice =
    nextTierArmPct !== null && entryPrice > 0
      ? side === 'SHORT'
        ? entryPrice * (1 - nextTierArmPct / 100)
        : entryPrice * (1 + nextTierArmPct / 100)
      : null;

  return {
    tier,
    peakGainPct,
    lockPrice,
    lockedGainPct,
    callbackPct,
    tierThresholdsPct: thresholds,
    nextTier,
    nextTierArmPct,
    nextTierArmPrice,
  };
}
