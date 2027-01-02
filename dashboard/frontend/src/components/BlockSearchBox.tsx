import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import {
  BLOCK_TITLES,
  blockBrowse,
  blockConditionParts,
  blockSuggest,
  nextBlockOp,
  readBlockSearch,
  slotDigits,
  withBlockFilters,
  withBlockValue,
  type BlockBrowseRow,
  type BlockCondition,
  type BlockOffered,
  type BlockSearch,
} from "../blockSyntax";
import { useNarrow } from "../narrow";
import { rangeLabel } from "../scheduleConditions";
import { ONLY_LABELS } from "../scheduleFilters";
import { SyntaxSearch, type Pill } from "./ScheduleTools";

function digitsIn(text: string): string {
  return slotDigits(readBlockSearch(text, Date.now()).words);
}

/** The slot page's search box: its digits search as typed, its expressions once added. */
export function BlockSearchBox({
  search,
  offered,
  onSearch,
}: {
  search: BlockSearch;
  offered: BlockOffered;
  onSearch: (next: BlockSearch) => void;
}): ReactElement {
  const { query, since, until, blocks, only } = search;
  const phone = useNarrow();
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(query);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const suggestFor = useCallback((before: string) => blockSuggest(before, offered), [offered]);
  const rows = useMemo(() => blockBrowse(offered), [offered]);
  // A search set elsewhere, as by the address, replaces what the box holds.
  useEffect(() => {
    setText((was) => (digitsIn(was) === slotDigits(query) ? was : query));
  }, [query]);

  const editPill = (key: string | null): void => {
    setEditing(key);
    setError(null);
  };
  const type = (next: string): void => {
    setText(next);
    setError(null);
    const digits = digitsIn(next);
    if (digits !== slotDigits(query)) onSearch({ ...search, query: digits });
  };
  const add = (): void => {
    const read = readBlockSearch(text, Date.now());
    const [problem] = read.errors;
    if (problem) {
      setError(problem);
      return;
    }
    if (read.filters.length === 0) {
      if (/[^\d,\s]/.test(read.words)) setError("Only slot numbers are searched; a filter looks like duration>400.");
      return;
    }
    onSearch(withBlockFilters({ ...search, query: slotDigits(read.words) }, read.filters));
    setText(read.words);
  };
  // A picked condition's value opens to type over.
  const pickRow = (row: BlockBrowseRow): void => {
    if (row.action.kind === "type") return;
    if (row.action.kind === "only") {
      onSearch(withBlockFilters(search, [row.action]));
      return;
    }
    const { key, op } = row.action.condition;
    const next = withBlockFilters(search, [row.action]);
    onSearch(next);
    editPill(`block:${next.blocks.findIndex((held) => held.key === key && held.op === op)}`);
  };
  const putCondition = (at: number, condition: BlockCondition): void =>
    onSearch({ ...search, blocks: blocks.map((held, index) => (index === at ? condition : held)) });

  const range = rangeLabel(since, until);
  const pills: Pill[] = [
    ...(range
      ? [{ kind: "plain", key: "range", label: range, onRemove: () => onSearch({ ...search, since: "", until: "" }) } as const]
      : []),
    ...only.map(
      (held): Pill => ({ kind: "plain", key: held, label: ONLY_LABELS[held], onRemove: () => onSearch({ ...search, only: [] }) }),
    ),
    ...blocks.map(
      (condition, at): Pill => ({
        kind: "condition",
        key: `block:${at}`,
        ...blockConditionParts(condition),
        draft: String(condition.value),
        onCycle: () => putCondition(at, nextBlockOp(condition)),
        onValue: (typed) => {
          const read = withBlockValue(condition, typed);
          if (typeof read === "string") {
            setError(read);
            return read;
          }
          editPill(null);
          putCondition(at, read);
          return null;
        },
        onRemove: () => {
          editPill(null);
          onSearch({ ...search, blocks: blocks.filter((_, index) => index !== at) });
        },
      }),
    ),
  ];
  const editingOpen = pills.some((pill) => pill.key === editing);
  const placeholder =
    pills.length > 0
      ? "Filter or search…"
      : phone
        ? "Search or filter: fill<50"
        : "Search or filter: slot number, txs<100, fill>80, earned>0.01, duration>240, is:skipped";

  return (
    <div className="produced-search">
      <SyntaxSearch
        text={text}
        placeholder={placeholder}
        label="Search blocks by slot number, or filter, e.g. duration>240"
        searches="slot numbers"
        suggestFor={suggestFor}
        rows={rows}
        titles={BLOCK_TITLES}
        foot="Times are local, e.g. 08:00 or Nov 2 08:00."
        pills={pills}
        editing={editing}
        inputRef={input}
        onText={type}
        onAdd={add}
        onBrowse={pickRow}
        onEdit={editPill}
        onClear={() => {
          editPill(null);
          setText("");
          onSearch({ query: "", since: "", until: "", blocks: [], only: [] });
        }}
      />
      {(error || editingOpen) && (
        <div className="schedule-from">
          {error && <span className="schedule-warn">{error}</span>}
          {editingOpen && <span className="schedule-from-hint">Enter applies, Esc cancels.</span>}
        </div>
      )}
    </div>
  );
}
