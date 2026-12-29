
import { sol } from "./format";
import type { Admission, VoteCost } from "./types";

export interface BalanceWarning {
  tone: "warn" | "bad";
  label: string;
  title?: string;
}

/** Under three days of votes warns, under a day is a fault; nothing on a node that is not the
 *  voter. */
export function identityWarning(
  balance: number | undefined,
  cost: VoteCost | undefined,
  voting: boolean | undefined,
): BalanceWarning | null {
  if (!voting || balance === undefined || cost === undefined || cost.kind !== "fees" || cost.per_day <= 0) {
    return null;
  }
  const days = balance / cost.per_day;
  if (days >= 3) return null;
  const title = `${days.toFixed(1)} days of votes at ${sol(cost.per_day)} SOL a day.`;
  if (days < 1) return { tone: "bad", label: "identity, under a day of votes", title };
  return { tone: "warn", label: "identity, under three days of votes", title };
}

/** Below the minimum the next epoch fails; one ticket above it, the one after. Delegators' pending
 *  rewards are held on top of the minimum. */
export function voteWarning(balance: number | undefined, cost: VoteCost | undefined): BalanceWarning | null {
  if (balance === undefined || cost === undefined || cost.kind !== "ticket") return null;
  const minimum = cost.minimum + cost.pending;
  if (balance >= minimum + cost.lamports) return null;
  if (balance < minimum) return { tone: "bad", label: "vote, below the admission ticket" };
  return { tone: "warn", label: "vote, one admission ticket left" };
}

export interface VoteRunway {
  ticket: number;
  pending: number;
  /** Epochs with a seat, their ticket burned: at most this one and the next. Null before the seats are known. */
  admitted: number[] | null;
  /** Epochs after the next that the balance covers, one ticket each. */
  epochs: number;
  /** The first and last of them; null when it covers none. */
  covers: [first: number, last: number] | null;
}

/** Each turn the account must hold rent, the ticket and its delegators' pending rewards, then burns the
 *  ticket for the epoch after the one starting, so the balance pays from two epochs on. */
export function voteRunway(
  balance: number | undefined,
  cost: VoteCost | undefined,
  admission: Admission | null | undefined,
  epoch: number | undefined,
): VoteRunway | null {
  if (balance === undefined || cost === undefined || cost.kind !== "ticket" || cost.lamports <= 0) return null;
  if (epoch === undefined) return null;
  const rent = cost.minimum - cost.lamports;
  const epochs = Math.max(0, Math.floor((balance - rent - cost.pending) / cost.lamports));
  return {
    ticket: cost.lamports,
    pending: cost.pending,
    admitted: admission ? admittedEpochs(admission, epoch) : null,
    epochs,
    covers: epochs > 0 ? [epoch + 2, epoch + 1 + epochs] : null,
  };
}

function admittedEpochs(admission: Admission, epoch: number): number[] {
  const admitted: number[] = [];
  if (admission.seat) admitted.push(epoch);
  if (admission.next_seat) admitted.push(epoch + 1);
  return admitted;
}
