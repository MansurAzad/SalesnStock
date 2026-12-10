import { DailyBranchScreen } from "@/components/boss/DailyBranchScreen";
import { DealerHouseScreens } from "@/components/boss/DealerHouseScreens";
import type { BossBranchRef } from "@/lib/boss-daily";

/**
 * Boss dashboard — daily carousel integration point (Worker 2 shell,
 * Worker 1 screens).
 *
 * The shell renders one of these per branch in the swipeable daily
 * carousel. Which component a branch gets is decided here, from the
 * `is_dealer_house` flag — never a name match — so a renamed or second
 * house just works:
 * - dealer house → DealerHouseScreens (its 3 internal screens)
 * - brand shop → DailyBranchScreen (its single screen)
 *
 * A screen stays until swiped — no auto-advance, no timeout (the
 * carousel in boss.tsx has no autoplay plugin).
 */
export function DailyBranchScreens({
  branch,
  date,
  isDealerHouse,
  refreshToken = 0,
}: {
  branch: BossBranchRef;
  date: string;
  isDealerHouse: boolean;
  /**
   * Full-CRUD Phase 7 (plan §5.2.4): bumped by useBossRealtime whenever
   * a money row changes anywhere; forwarded to the branch screen so it
   * re-fetches silently. The initial load (token 0) is not silent.
   */
  refreshToken?: number;
}) {
  if (isDealerHouse)
    return <DealerHouseScreens branch={branch} date={date} refreshToken={refreshToken} />;
  return <DailyBranchScreen branch={branch} date={date} refreshToken={refreshToken} />;
}
