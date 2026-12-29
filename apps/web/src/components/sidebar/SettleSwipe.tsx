import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { T } from "gt-react";
import { CircleCheckIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import {
  isMomentumTail,
  isMouseWheelNotch,
  isVerticalScroll,
  MOMENTUM_SAMPLE_SIZE,
  SWIPE_AXIS_LOCK_DISTANCE,
} from "../HistorySwipeNavigation";
import { useDismissSharedTooltip } from "../ui/shared-tooltip";

const SETTLE_DISTANCE = 96;
// Browsers do not report when the fingers lift, so a quiet wheel stands in for it.
const WHEEL_IDLE_MS = 140;
const SLIDE_MS = 180;

type SwipedRow = { item: HTMLElement; surface: HTMLElement; threadRef: ScopedThreadRef };
type Gesture =
  | { kind: "pending"; row: SwipedRow; sumX: number; sumY: number; notchesOnly: boolean }
  | {
      kind: "tracking";
      row: SwipedRow;
      distance: number;
      deltas: number[];
      travelX: number;
      travelY: number;
    }
  // Not a swipe, or one already decided: the rest of its events are ignored.
  | { kind: "ignored" };

function findSwipedRow(event: WheelEvent): SwipedRow | null {
  if (!(event.target instanceof Element)) return null;
  const item = event.target.closest<HTMLElement>("[data-settle-swipe]");
  const surface = item?.querySelector<HTMLElement>("[data-sidebar-row]");
  const threadRef = parseScopedThreadKey(item?.dataset.threadItem ?? "");
  return item && surface && threadRef ? { item, surface, threadRef } : null;
}

function slide(surface: HTMLElement, offset: number, animate: boolean) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  surface.style.transition = animate && !reduced ? `transform ${SLIDE_MS}ms ease-out` : "none";
  surface.style.transform = offset === 0 ? "" : `translateX(${-offset}px)`;
}

/** A two-finger trackpad swipe from right to left on a thread row settles the thread. */
export function SettleSwipe(props: { onSettle: (threadRef: ScopedThreadRef) => Promise<void> }) {
  const [reveal, setReveal] = useState<{
    item: HTMLElement;
    offset: number;
    armed: boolean;
    animate: boolean;
  } | null>(null);
  const settle = useStableCallback(props.onSettle);
  const dismissHoverCard = useStableCallback(useDismissSharedTooltip());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window wheel and desktop gesture listeners track trackpad swipes
  useEffect(() => {
    let gesture: Gesture | null = null;
    let idleTimer: number | undefined;

    const moveRow = ({ item, surface }: SwipedRow, offset: number, animate: boolean) => {
      slide(surface, offset, animate);
      setReveal({ item, offset, armed: offset >= SETTLE_DISTANCE, animate });
    };
    const springBack = (row: SwipedRow) => moveRow(row, 0, true);
    const release = () => {
      if (gesture?.kind === "tracking") {
        const { row, distance } = gesture;
        if (distance >= SETTLE_DISTANCE && row.item.isConnected) {
          moveRow(row, row.item.clientWidth, true);
          // Still listed afterwards means the settle failed or the row was reused in its new place.
          void settle(row.threadRef).finally(() => springBack(row));
        } else {
          springBack(row);
        }
      }
      gesture = { kind: "ignored" };
    };
    const finish = () => {
      if (gesture?.kind === "tracking") release();
      gesture = null;
    };
    const cancel = () => {
      if (gesture?.kind === "tracking") springBack(gesture.row);
      gesture = { kind: "ignored" };
    };

    // Chromium brackets each trackpad scroll, momentum included, with these.
    const unsubscribeBegin = window.desktopBridge?.onTrackpadScrollBegin(() => {
      if (gesture?.kind === "ignored") gesture = null;
    });
    const unsubscribeEnd = window.desktopBridge?.onTrackpadScrollEnd(finish);

    const onWheel = (event: WheelEvent) => {
      if (window.desktopBridge === undefined) {
        window.clearTimeout(idleTimer);
        idleTimer = window.setTimeout(finish, WHEEL_IDLE_MS);
      }
      if (event.shiftKey || event.ctrlKey || event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) {
        return cancel();
      }
      if (gesture === null) {
        const row = findSwipedRow(event);
        gesture = row
          ? { kind: "pending", row, sumX: 0, sumY: 0, notchesOnly: true }
          : { kind: "ignored" };
      }
      if (gesture.kind === "ignored") return;
      const moved = event.deltaX !== 0 || event.deltaY !== 0;
      if (gesture.kind === "pending") {
        if (moved && !isMouseWheelNotch(event)) gesture.notchesOnly = false;
        gesture.sumX += event.deltaX;
        gesture.sumY += event.deltaY;
        const travelX = Math.abs(gesture.sumX);
        const travelY = Math.abs(gesture.sumY);
        if (travelX + travelY < SWIPE_AXIS_LOCK_DISTANCE) return;
        if (gesture.sumX <= travelY || isVerticalScroll(travelX, travelY)) return cancel();
        // A tilt wheel sends the same sideways deltas as a trackpad, but only in whole notches.
        if (gesture.notchesOnly) return;
        dismissHoverCard(gesture.row.surface);
        gesture = {
          kind: "tracking",
          row: gesture.row,
          distance: gesture.sumX,
          deltas: [],
          travelX,
          travelY,
        };
      } else {
        if (!moved) return release();
        gesture.travelX += Math.abs(event.deltaX);
        gesture.travelY += Math.abs(event.deltaY);
        if (isVerticalScroll(gesture.travelX, gesture.travelY)) return cancel();
        gesture.deltas = [...gesture.deltas.slice(1 - MOMENTUM_SAMPLE_SIZE), event.deltaX];
        if (isMomentumTail(gesture.deltas)) return release();
        gesture.distance = Math.max(0, gesture.distance + event.deltaX);
      }
      moveRow(gesture.row, Math.min(gesture.distance, gesture.row.item.clientWidth), false);
    };
    window.addEventListener("wheel", onWheel, { capture: true, passive: true });
    return () => {
      window.clearTimeout(idleTimer);
      if (gesture?.kind === "tracking") slide(gesture.row.surface, 0, false);
      unsubscribeBegin?.();
      unsubscribeEnd?.();
      window.removeEventListener("wheel", onWheel, { capture: true });
    };
  }, [dismissHoverCard, settle]);

  if (reveal === null || !reveal.item.isConnected) return null;
  return createPortal(
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-y-0.5 right-0 flex items-center justify-end overflow-hidden rounded-md text-xs font-medium transition-colors duration-100",
        reveal.armed ? "bg-success text-white" : "bg-success/15 text-success-foreground",
        reveal.animate && "transition-[width,background-color] duration-180 ease-out",
        "motion-reduce:transition-none",
      )}
      style={{ width: reveal.offset }}
    >
      <span className="flex shrink-0 items-center gap-1.5 px-3">
        <CircleCheckIcon className="size-4" />
        <T>Settle</T>
      </span>
    </div>,
    reveal.item,
  );
}
