import { useEffect, useState, type ReactElement } from "react";
import { blockStamp, blockTime, count, percent } from "../format";
import {
  SKIP_WORD,
  busyIsOut,
  hasChart,
  heldOpen,
  isLate,
  limitMillis,
  logSearch,
  runAt,
  sentMillis,
  skipState,
  slotMillis,
  timeIsOut,
  waitIsOut,
  waitText,
  type SkipRun,
  type SkipState,
} from "../skips";
import { turnRangeShortLabel } from "../turns";
import type { SkipReading, SkippedWindow, WindowSlot } from "../types";
import { useRequests, useRewind } from "../useStore";
import { useCopied } from "./Copyable";

/** Enough before the turn to watch it come. */
const REWIND_LEAD_MS = 2_000;

const ms = (value: number): string => `${count(Math.round(value))} ms`;
const share = (value: number): string => percent(value, 0);

export function SkippedRow({
  run,
  epoch,
  inTurn,
  open,
  onToggle,
}: {
  run: SkipRun;
  epoch: number | null;
  inTurn: boolean;
  open: boolean;
  onToggle: () => void;
}): ReactElement {
  const state = skipState(run);
  const at = runAt(run);
  return (
    <div
      className={`produced-block is-skipped${open ? " is-open" : ""}${inTurn ? " is-in-turn" : ""}`}
      id={`block-${run.key}`}
    >
      <button type="button" className="produced-head" onClick={onToggle} aria-expanded={open}>
        <span className="produced-id">
          <span className="produced-slot">{turnRangeShortLabel(run)}</span>
          <span className="produced-when">{blockStamp(at)}</span>
        </span>
        <span className="skip-words">
          <b>{count(run.last - run.first + 1)} skipped</b>
          {state && <span>{SKIP_WORD[state]}</span>}
        </span>
      </button>
      {open && <SkippedDrawer run={run} state={state} at={at} epoch={epoch} />}
    </div>
  );
}

function SkippedDrawer({
  run,
  state,
  at,
  epoch,
}: {
  run: SkipRun;
  state: SkipState | null;
  at: number | null;
  epoch: number | null;
}): ReactElement {
  const { window } = run;
  return (
    <div className="produced-detail">
      {hasChart(window) && <SkipChart window={window} />}
      <SkipFigures run={run} state={state} />
      <SkipActions window={window} at={at} />
      <div className="produced-foot">
        <span className="produced-foot-slot">{turnRangeShortLabel(run)}</span>
        <span className="produced-time">{blockTime(at)}</span>
        {epoch !== null && <span className="produced-time">epoch {count(epoch)}</span>}
      </div>
    </div>
  );
}

function outcomeOf(slot: WindowSlot): string {
  if (!slot.skipped) return "landed";
  return slot.open_millis === null && slot.sent_micros === null ? "not started" : "skipped";
}

function SkipChart({ window }: { window: SkippedWindow }): ReactElement {
  const length = slotMillis(window);
  const most = Math.max(2.25 * length, ...window.slots.map((slot) => 1.05 * (sentMillis(slot) ?? 0)));
  const place = (value: number): string => `${(100 * value) / most}%`;
  return (
    <div className="skip-chart">
      <div className="skip-line is-head">
        <span className="skip-slot">slot</span>
        <span className="skip-open">open for</span>
        <span className="skip-axis">
          <span className="skip-axis-name">last shred sent</span>
          <span className="skip-axis-mark" style={{ left: place(length) }}>
            {ms(length)}
          </span>
        </span>
        <span className="skip-sent">sent</span>
        <span className="skip-outcome">outcome</span>
      </div>
      {window.slots
        .map((slot, index) => {
          const sent = sentMillis(slot);
          const late = isLate(window, slot) ? " is-out" : "";
          return (
            <div className="skip-line" key={index}>
              <span className="skip-slot">{count(window.slot + index)}</span>
              <span className={`skip-open${slot.open_millis === null ? " is-none" : ""}`}>
                {slot.open_millis === null ? (
                  "—"
                ) : (
                  <>
                    <span className="skip-open-word">open </span>
                    {ms(slot.open_millis)}
                  </>
                )}
              </span>
              <span className="skip-track">
                {sent !== null && <span className={`skip-bar${late}`} style={{ width: place(sent) }} />}
                <span className="skip-mark" style={{ left: place(length) }} />
              </span>
              <span className={`skip-sent${sent === null ? " is-none" : late}`}>{sent === null ? "—" : ms(sent)}</span>
              <span className={`skip-outcome${slot.skipped ? " is-out" : ""}`}>{outcomeOf(slot)}</span>
            </div>
          );
        })
        .reverse()}
    </div>
  );
}

function SkipFigures({ run, state }: { run: SkipRun; state: SkipState | null }): ReactElement {
  const { window } = run;
  const index = run.first - window.slot;
  const votes = window.slots[index]?.votes ?? null;
  const ofRanks = (value: number): string => `${count(value)} of ${count(votes?.ranks ?? 0)}`;
  const sent = state === "late" || state === "sent";
  const goAhead = state === "go-ahead" ? heldOpen(window, index) : null;
  return (
    <div className="skip-figures">
      {goAhead !== null && (
        <>
          <Figure label="go-ahead after start" title="How long the turn's first block was held open." value={ms(goAhead)} out />
          <Figure
            label={`slot ${index + 1}'s limit`}
            title="When that block had to be finished, from the turn's start."
            value={ms(limitMillis(window, index))}
          />
        </>
      )}
      {!sent && goAhead === null && (
        <>
          <Read
            label="block before finalized"
            title="From the first shred of the block before the turn to it being finalized and rooted here."
            reading={window.finalized}
            text={ms}
            out={timeIsOut(window.finalized)}
          />
          <Read
            label="block before replayed"
            title="From the first shred of the block before the turn to it being replayed here."
            reading={window.replayed}
            text={ms}
            out={timeIsOut(window.replayed)}
          />
        </>
      )}
      <Read
        label="ledger disk wait"
        title="Mean wait per operation on the ledger's disk in the turn's worst second."
        reading={window.disk_wait}
        text={waitText}
        out={waitIsOut(window.disk_wait)}
      />
      {!sent && (
        <Read
          label="ledger disk busy"
          title="Share of the turn's worst second the ledger's disk was busy."
          reading={window.disk_busy}
          text={share}
          out={busyIsOut(window.disk_busy)}
        />
      )}
      <Figure
        label="skip votes"
        title="Validators paid for voting to skip the run's first slot."
        value={votes ? ofRanks(votes.skip) : null}
      />
      {sent && (
        <Figure
          label="votes for the block"
          title="Validators paid for voting for the run's first block."
          value={votes ? ofRanks(votes.notar) : null}
        />
      )}
    </div>
  );
}

function Read({
  label,
  title,
  reading,
  text,
  out,
}: {
  label: string;
  title: string;
  reading: SkipReading | null;
  text: (value: number) => string;
  out: boolean;
}): ReactElement {
  return (
    <Figure
      label={label}
      title={title}
      value={reading && text(reading.value)}
      usual={reading?.usual == null ? undefined : text(reading.usual)}
      out={out}
    />
  );
}

function Figure({
  label,
  title,
  value,
  usual,
  out,
}: {
  label: string;
  title: string;
  value: string | null;
  usual?: string;
  out?: boolean;
}): ReactElement {
  return (
    <div className="skip-figure" title={title}>
      <b className={out ? "is-out" : undefined}>{value ?? "—"}</b>
      <span>{label}</span>
      {usual !== undefined && <span className="skip-usual">usual {usual}</span>}
    </div>
  );
}

function SkipActions({ window, at }: { window: SkippedWindow; at: number | null }): ReactElement {
  const rewind = useRewind();
  const offset = useRequests().getClockOffset() ?? 0;
  const [copied, copy] = useCopied();
  const [earliest, setEarliest] = useState(() => rewind.earliest());
  // A page that has been live knows only its own minutes of the recording.
  useEffect(() => {
    let isShown = true;
    void rewind.archive.refresh().then(() => {
      if (isShown) setEarliest(rewind.earliest());
    });
    return () => {
      isShown = false;
    };
  }, [rewind]);
  const target = at === null ? null : at + offset - REWIND_LEAD_MS;
  return (
    <div className="skip-actions">
      {target !== null && earliest !== null && target >= earliest && (
        <button type="button" onClick={() => void rewind.goTo(target)}>
          Rewind to this moment
        </button>
      )}
      <button type="button" onClick={() => void copy(logSearch(window))}>
        {copied ? "Copied" : "Copy a log search"}
      </button>
    </div>
  );
}
