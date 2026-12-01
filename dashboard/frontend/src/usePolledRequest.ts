import { useEffect, useRef, useState } from "react";
import type { Requests } from "./store";
import { useStore } from "./useStore";

/** Until the first reply holds something, since the validator gathers it only once asked. */
const FIRST_POLL_MS = 1_000;

/** A reply asked for again every `everyMs` while mounted; the validator gathers it only while asked.
 *  A new `key` asks at once, and a reply `fresh` rejects is asked for again as if it were null. */
export function usePolledRequest<R extends "peers.gossip" | "cluster.charts" | "cluster.path">(
  route: R,
  everyMs: number,
  key?: number,
  fresh?: (reply: NonNullable<Requests[R]["reply"]>) => boolean,
): Requests[R]["reply"] {
  const store = useStore();
  const [reply, setReply] = useState<Requests[R]["reply"]>(null);
  const freshRef = useRef(fresh);
  freshRef.current = fresh;
  // Asked once the socket is open, and again on each new one. A past view holds the last reply.
  const open = store.getConnection() === "open" && (store.isLive() || reply === null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      store.request(route, {}).then(
        (got) => {
          if (!live) return;
          const usable = got !== null && (freshRef.current?.(got) ?? true);
          if (usable) setReply(got);
          timer = setTimeout(load, usable ? everyMs : FIRST_POLL_MS);
        },
        () => {
          if (live) timer = setTimeout(load, FIRST_POLL_MS);
        },
      );
    };
    load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [store, open, route, everyMs, key]);
  return reply;
}
