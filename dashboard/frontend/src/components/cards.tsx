import type { CSSProperties, ReactElement, ReactNode } from "react";
import { count, decimal, duration, percent, sol, solCompact } from "../format";
import { MATRIX_WINDOW_SECONDS, readoutMean, READOUT_SECONDS } from "../matrix";
import { noSeatDetail } from "../admission";
import { creditsShare, participationShare, shareText, standingText, withStanding } from "../credits";
import { leaderLabel, lostNote, MISS_PLACES, missMarks, missTotal, placeExplain, turnMarks } from "../misses";
import { leaderSlotsLeft } from "../schedule";
import { barParts, earningsTotal, kept } from "../earnings";
import type { BarParts } from "../earnings";
import type { Admission, EpochEarnings, EpochInfo, VoteParticipation } from "../types";
import { STAKE_TICKS, stakeTicks } from "../stake";
import { useAlpenglow } from "../consensus";
import { useBalancesHidden } from "../balances";
import { useNarrow } from "../narrow";
import { RENDER_LAG_MS, useChartEdge, windowed } from "../useNow";
import { useStore } from "../useStore";
import { Card, Explain, Meter, Stat } from "./primitives";
import { ExpandButton } from "./ExpandPanel";
import { TpsMatrix } from "./TpsMatrix";

export function EpochCard({
  missesOpen,
  onToggleMisses,
}: {
  missesOpen: boolean;
  onToggleMisses: () => void;
}): ReactElement {
  const store = useStore();
  const epoch = store.get("epoch", "new");
  const slot = store.get("summary", "completed_slot");
  // Sent by the server, which measures the slot rate and holds the answer
  // still unless it really moves.
  const remainingNanos = store.get("summary", "epoch_remaining_nanos");
  const balancesHidden = useBalancesHidden();

  if (!epoch) return <Card title="This epoch">{waiting}</Card>;

  const completed = slot ?? epoch.start_slot;
  const elapsed = Math.max(0, completed - epoch.start_slot);
  const progress = elapsed / Math.max(1, epoch.slots_in_epoch);
  const remainingMs = remainingNanos === undefined ? undefined : remainingNanos / 1e6;
  const left = leaderSlotsLeft(epoch.my_leader_slots, completed);
  const admission = store.get("summary", "admission");
  const seated = !admission || admission.seat;
  const earnings = store.get("summary", "epoch_earnings");
  const shown = seated && !balancesHidden && earnings?.epoch === epoch.epoch ? earnings : null;

  return (
    <Card title="This epoch" aside={count(epoch.epoch)} className="epoch-body">
      <div className="stat-grid">
        <Stat label="until the next epoch" value={duration(remainingMs)} />
        <Stat
          label={`of our leader slots left, ${count(epoch.my_leader_slots.length)} this epoch`}
          value={count(left)}
        />
        {seated ? (
          <>
            <VoteCreditsStat epoch={epoch} />
            <MissesStat epoch={epoch} open={missesOpen} onToggle={onToggleMisses} />
          </>
        ) : (
          <NoSeatStat admission={admission} />
        )}
      </div>
      {shown ? (
        <EarningsBars earnings={shown} epoch={epoch} progress={progress} />
      ) : (
        <EpochMeter fraction={progress} epoch={epoch} />
      )}
      <div className={shown ? "card-footnote epoch-earn-foot" : "card-footnote"}>
        <span>
          slot {count(elapsed)} of {count(epoch.slots_in_epoch)}
        </span>
        {shown && <EarningsTotal earnings={shown} />}
      </div>
    </Card>
  );
}

function VoteCreditsStat({ epoch }: { epoch: EpochInfo }) {
  const store = useStore();
  const credits = store.get("summary", "vote_credits");
  const participation = store.get("summary", "vote_participation");
  const alpenglow = useAlpenglow();
  if (!credits || credits.epoch !== epoch.epoch) return null;
  if (alpenglow) {
    const share = participationShare(participation, epoch.epoch);
    if (share === null || !participation) return null;
    const best = participation.cluster_max;
    return (
      <Stat
        label={`of the best since slot ${count(participation.since_slot)}, votes rewarded in ${count(participation.paid)} of ${count(participation.rewarded)} slots`}
        value={shareText(share)}
        explain={withStanding(
          "Slots whose reward certificate included this validator's vote, against the validator rewarded for the most of them",
          standingText(participation.paid, best, participation.cluster_median, "slot"),
        )}
      />
    );
  }
  const best = credits.cluster_max;
  const share = creditsShare(credits.credits, best);
  if (share === null || best === null) {
    return <Stat label="vote credits" value={count(credits.credits)} />;
  }
  return (
    <Stat
      label={`of the best this epoch, ${count(credits.credits)} credits`}
      value={shareText(share)}
      explain={withStanding(
        "Vote credits against the most any staked validator has earned this epoch",
        standingText(credits.credits, best, credits.cluster_median, "credit"),
      )}
    />
  );
}

function NoSeatStat({ admission }: { admission: Admission }) {
  return (
    <Stat
      label="this epoch, so no vote is rewarded"
      value="no seat"
      tone="warn"
      sub={noSeatDetail(admission)}
      explain="The admitted set is the two thousand highest-staked vote accounts that cover the admission ticket, and votes from outside it count for nothing."
    />
  );
}

function MissesStat({ epoch, open, onToggle }: { epoch: EpochInfo; open: boolean; onToggle: () => void }) {
  const participation = useStore().get("summary", "vote_participation");
  const alpenglow = useAlpenglow();
  if (!alpenglow || !participation || participation.epoch !== epoch.epoch) return null;
  const total = missTotal(participation.misses);
  return (
    <Stat
      label="votes not rewarded, and where"
      value={
        total > 0 ? (
          <button
            type="button"
            className="stat-trigger"
            aria-expanded={open}
            title={open ? "Close the list" : "List each one"}
            onClick={onToggle}
          >
            {count(total)}
          </button>
        ) : (
          count(total)
        )
      }
      sub={total > 0 ? <MissesSplit participation={participation} /> : undefined}
      explain="Slots whose certificate paid other validators but not this one. A slot with more than one cause counts in the first."
    />
  );
}

function MissesSplit({ participation }: { participation: VoteParticipation }) {
  const { misses } = participation;
  const places = MISS_PLACES.filter((place) => misses[place] > 0);
  const note = lostNote(participation);
  return (
    <div className="misses">
      <div className="misses-bar" aria-hidden="true">
        {places.map((place) => (
          <i key={place} className={`is-${place}`} style={{ flexGrow: misses[place] }} />
        ))}
      </div>
      <div className="misses-legend">
        {places.map((place) => (
          <Explain key={place} text={placeExplain(place, participation)}>
            <i className={`misses-swatch is-${place}`} />
            <span>
              <b>{count(misses[place])}</b> {place}
            </span>
          </Explain>
        ))}
      </div>
      {note && (
        <div className="misses-note">
          <Explain
            className="misses-leaders"
            text={note.leaders.map((leader) => (
              <span key={leader.identity}>
                {leaderLabel(leader)} · {count(leader.count)}
              </span>
            ))}
          >
            {note.text}
          </Explain>
        </div>
      )}
    </div>
  );
}

/** Our leader turns and unrewarded votes along the epoch, or nothing before alpenglow. */
function useEpochMarks(epoch: EpochInfo): ReactNode[] | undefined {
  const participation = useStore().get("summary", "vote_participation");
  const alpenglow = useAlpenglow();
  if (!alpenglow || !participation || participation.epoch !== epoch.epoch) return undefined;
  const turns = turnMarks(epoch.my_leader_slots, epoch.start_slot, epoch.slots_in_epoch) ?? [];
  const misses = missMarks(participation.miss_bins);
  if (turns.length === 0 && misses.length === 0) return undefined;
  return [
    ...turns.map((at) => (
      <i key={`turn-${at}`} className="meter-mark is-turn" style={{ left: `${at * 100}%` }} />
    )),
    ...misses.map(({ at, weight }) => (
      <i
        key={`miss-${at}`}
        className="meter-mark is-miss"
        style={{ left: `${at * 100}%`, opacity: 0.35 + weight * 0.6 }}
      />
    )),
  ];
}

function EpochMeter({ fraction, epoch }: { fraction: number; epoch: EpochInfo }) {
  return <Meter fraction={fraction}>{useEpochMarks(epoch)}</Meter>;
}

/** Voting accrues with the epoch, so its bar is the meter and carries the meter's marks. */
function EarningsBars({
  earnings,
  epoch,
  progress,
}: {
  earnings: EpochEarnings;
  epoch: EpochInfo;
  progress: number;
}): ReactElement {
  const marks = useEpochMarks(epoch);
  const bps = earnings.commission_bps;
  return (
    <div className="epoch-earn">
      <EarningsRow
        label="voting"
        kind="vote"
        parts={barParts(earnings.voting, earnings.voting_lost, earnings.voting_max)}
        value={kept(earnings.voting, bps)}
        explain="Our share of what our votes earned this epoch; red is what missed votes would have paid."
        progress={progress}
      >
        {marks}
      </EarningsRow>
      <EarningsRow
        label="producer bonus"
        kind="bonus"
        parts={barParts(earnings.bonus, earnings.bonus_lost, earnings.bonus_max)}
        value={kept(earnings.bonus, bps)}
        explain="Our share of what our blocks earned for the votes they carried; red is votes left out and blocks skipped."
      />
    </div>
  );
}

function EarningsRow({
  label,
  kind,
  parts,
  value,
  explain,
  progress,
  children,
}: {
  label: string;
  kind: "vote" | "bonus";
  parts: BarParts;
  value: number;
  explain: string;
  progress?: number;
  children?: ReactNode;
}): ReactElement {
  return (
    <div className="epoch-earn-row">
      <span className="epoch-earn-name">
        <i className={`epoch-earn-swatch is-${kind}`} />
        <Explain text={explain}>{label}</Explain>
      </span>
      <span
        className={children ? "epoch-earn-bar has-marks" : "epoch-earn-bar"}
        role={progress === undefined ? undefined : "progressbar"}
        aria-valuenow={progress === undefined ? undefined : Math.round(progress * 100)}
      >
        <i className={`is-${kind}`} style={{ width: `${parts.earned * 100}%` }} />
        <i className="is-lost" style={{ width: `${parts.lost * 100}%` }} />
        {children && (
          <span className="meter-marks" aria-hidden="true">
            {children}
          </span>
        )}
      </span>
      <span className="epoch-earn-value">{sol(value, 3)}</span>
    </div>
  );
}

function EarningsTotal({ earnings }: { earnings: EpochEarnings }): ReactElement {
  const { kept: ours, rest } = earningsTotal(earnings);
  const unread = earnings.unread;
  return (
    <Explain
      text={
        unread === 1
          ? "One of our blocks is no longer in the ledger, so its bonus counts as voting."
          : unread > 1
            ? `${count(unread)} of our blocks are no longer in the ledger, so their bonus counts as voting.`
            : "Our commission's share of this epoch's inflation reward, paid at the epoch's end."
      }
    >
      <span>
        <b>{ours}</b> {rest}
      </span>
    </Explain>
  );
}

/** Ticks show a share too small for an arc. */
function StakeStrip({ delinquent, total }: { delinquent: number; total: number }) {
  const { full, partial } = stakeTicks(delinquent, total);

  return (
    <div className="stake-strip" aria-hidden="true">
      {Array.from({ length: STAKE_TICKS }, (_unused, index) => {
        const fromRight = STAKE_TICKS - 1 - index;
        if (fromRight < full) return <i key={index} className="is-delinquent" />;
        if (fromRight === full && partial > 0) {
          return (
            <i
              key={index}
              className="is-part"
              // Filled upwards: a fraction of a tick's width is a smudge, of
              // its height a mark.
              style={{ "--fill": `${partial * 100}%` } as CSSProperties}
            />
          );
        }
        return <i key={index} />;
      })}
    </div>
  );
}

export function ClusterCard(): ReactElement {
  const store = useStore();
  const counts = store.get("summary", "validator_counts");
  if (!counts) return <Card title="Cluster">{waiting}</Card>;

  const total = counts.non_delinquent_stake + counts.delinquent_stake;
  const delinquent = total === 0 ? 0 : counts.delinquent_stake / total;

  return (
    <Card title="Cluster" className="validators-body">
      <div className="stat-grid">
        <Stat label="active stake, SOL" value={solCompact(counts.non_delinquent_stake)} />
        <Stat
          label={`delinquent, ${solCompact(counts.delinquent_stake)} SOL`}
          value={percent(delinquent)}
          tone={counts.delinquent_stake > 0 ? "bad" : undefined}
          explain="Stake of validators whose last vote is more than 128 slots behind this node's own bank."
        />
        <Stat
          label={`validators voting, ${count(counts.delinquent)} delinquent`}
          value={
            <>
              {count(counts.total - counts.delinquent)}{" "}
              <small className="stat-of">of {count(counts.total)}</small>
            </>
          }
        />
        <Stat
          label="nodes advertising RPC"
          value={count(counts.rpc_nodes)}
          explain="Peers advertising an RPC address in gossip on this shred version."
        />
      </div>
      <div className="stake-share">
        <StakeStrip delinquent={counts.delinquent_stake} total={total} />
        <div className="stake-share-key">each tick is 2% of staked SOL</div>
      </div>
    </Card>
  );
}

export function TransactionsCard({ onExpand }: { onExpand: () => void }): ReactElement {
  const store = useStore();
  const alpenglow = useAlpenglow();
  const samples = store.getTps();
  const narrow = useNarrow();
  // Drawn behind live on the validator's clock, so the newest column is complete rather than
  // arriving mid-second. The peak is read from the same window the grid draws.
  const edge = useChartEdge();
  const tps = readoutMean(samples, READOUT_SECONDS, edge + RENDER_LAG_MS - (READOUT_SECONDS + 1) * 1000);
  const visible = windowed(
    samples,
    edge,
    MATRIX_WINDOW_SECONDS * 1000,
    (sample) => sample.timestamp_nanos,
  );
  const peak = visible.length > 0 ? Math.max(...visible.map((sample) => sample.total)) : null;

  const figures = (
    <div className="tps-rows">
      {!alpenglow && <SeriesRow label="vote" series="vote" value={decimal(tps?.vote)} />}
      <SeriesRow
        label={alpenglow ? "failed" : "non-vote failed"}
        series="failed"
        value={decimal(tps?.non_vote_failed)}
      />
      <SeriesRow
        label={alpenglow ? "succeeded" : "non-vote succeeded"}
        series="success"
        value={decimal(tps?.non_vote_success)}
      />
      <div className="tps-row is-peak">
        <span className="tps-name">
          <Explain text="The busiest second in the window, which sets the top of the grid.">
            60s peak
          </Explain>
        </span>
        <span className="tps-value">{peak === null ? "—" : decimal(peak, 0)}</span>
      </div>
    </div>
  );

  return (
    <Card
      title="Transactions"
      aside={
        <>
          last 60s
          <ExpandButton title="Transactions" onExpand={onExpand} />
        </>
      }
      className="transactions-body"
    >
      <div className="tps-readout">
        <div className="tps-total">
          <div className="tps-total-value">{decimal(tps?.total)}</div>
          <div className="tps-total-label">
            <Explain
              text={
                alpenglow
                  ? "Transactions confirmed per second, averaged over the newest samples."
                  : "Transactions confirmed per second, averaged over the newest samples, with votes as the base of each column."
              }
            >
              per second, {READOUT_SECONDS}s mean
            </Explain>
          </div>
        </div>
        {!narrow && figures}
      </div>
      <div className="tps-plot">
        <TpsMatrix samples={visible} short={narrow} />
      </div>
      {narrow && figures}
    </Card>
  );
}

function SeriesRow({
  label,
  series,
  value,
}: {
  label: string;
  series: "vote" | "failed" | "success";
  value: string;
}) {
  return (
    <div className="tps-row">
      <span className="tps-name">
        <i className={`tps-swatch is-${series}`} aria-hidden="true" />
        {label}
      </span>
      <span className={`tps-value is-${series}`}>{value}</span>
    </div>
  );
}

const waiting = <div className="card-footnote">waiting for data…</div>;
