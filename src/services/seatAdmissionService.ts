import { resolveStakeAmountForMode } from '../config/economy';
import { GameMode } from '../domain/gameMode';

interface AdmissionWallet {
  rtcBalance?: number;
  usdBalance?: number;
  availableBalance?: number;
}

export const resolveBalanceForMode = (wallet: AdmissionWallet | null, mode?: GameMode): number => {
  if (mode === GameMode.USD_CONTEST || mode === GameMode.PRIVATE_USD_TABLE) {
    return wallet?.usdBalance ?? wallet?.availableBalance ?? 0;
  }
  return wallet?.rtcBalance ?? 0;
};

export const requiredAdmissionBalance = (stake: number, mode?: GameMode): number =>
  resolveStakeAmountForMode(stake, mode) * (
    mode === undefined || mode === GameMode.FREE_RTC_TABLE || mode === GameMode.PRIVATE_USD_TABLE ? 4 : 1
  );

export const hasAdmissionBalance = (stake: number, mode: GameMode | undefined, availableBalance: number): boolean =>
  availableBalance >= requiredAdmissionBalance(stake, mode);

export const getRtcAdmissionEligibility = (stake: number, mode: GameMode | undefined, wallet: AdmissionWallet | null) => {
  const stakeRtc = resolveStakeAmountForMode(stake, mode);
  const requiredRtc = requiredAdmissionBalance(stake, mode);
  const rtcBalance = wallet?.rtcBalance;
  const knownBalance = typeof rtcBalance === 'number' && Number.isFinite(rtcBalance);
  return {
    stakeTier: stake,
    mode: mode ?? GameMode.FREE_RTC_TABLE,
    stakeRtc,
    requiredRtc,
    canAfford: knownBalance ? hasAdmissionBalance(stake, mode, rtcBalance) : null,
    additionalRtc: knownBalance ? Math.max(0, requiredRtc - rtcBalance) : null,
  };
};
