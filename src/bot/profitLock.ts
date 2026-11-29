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
  const atrEst = Math.max(0.18, stopLossPercent / 2.1);

  const t1Arm = Math.max(0.37, trailingActivationPercent);
  const t2Arm = Math.max(t1Arm * 1.65, atrEst * 1.95);
  const t3Arm = Math.max(t1Arm * 2.35, atrEst * 2.65);
  const t4Arm = Math.max(t1Arm * 3.1, atrEst * 3.35);
  const thresholds: [number, number, number, number] = [
    Number(t1Arm.toFixed(2)),
    Number(t2Arm.toFixed(2)),
    Number(t3Arm.toFixed(2)),
    Number(t4Arm.toFixed(2)),
  ];

  const peakGainPct =
    entryPrice > 0
      ? side === 'SHORT'
        ? ((entryPrice - peakPrice) / entryPrice) * 100
        : ((peakPrice - entryPrice) / entryPrice) * 100
      : 0;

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
  const feeFloorPct = Math.max(0.04, feePercentPerSide * 2 + 0.05);

  let lockPrice: number | null = null;
  let callbackPct: number | null = null;

  if (tier >= 1 && entryPrice > 0) {
    let minRetainPct = feeFloorPct;
    if (tier === 1) {
      callbackPct = Math.max(0.18, trailingCallbackPercent);
      minRetainPct = Math.max(feeFloorPct + 0.11, peakGainPct * 0.56);
    } else if (tier === 2) {
      callbackPct = Math.max(0.14, trailingCallbackPercent * 0.65);
      minRetainPct = Math.max(feeFloorPct + 0.12, peakGainPct * 0.62);
    } else if (tier === 3) {
      callbackPct = Math.max(0.11, trailingCallbackPercent * 0.48);
      minRetainPct = Math.max(feeFloorPct + 0.18, peakGainPct * 0.76);
    } else {
      callbackPct = Math.max(0.08, trailingCallbackPercent * 0.3);
      minRetainPct = Math.max(feeFloorPct + 0.24, peakGainPct * 0.87);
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
