import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { T } from "gt-react";
import { CircleCheckIcon, ClockIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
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
import type { SnoozePreset } from "../Sidebar.snooze";
import { Menu, MenuTrigger } from "../ui/menu";
import { useDismissSharedTooltip } from "../ui/shared-tooltip";
import { SnoozeMenuPopup } from "./SnoozeMenuPopup";

const ACTION_WIDTH = 64;
// The swipe that opens the actions stops there, with only a little give.
const STOP_GIVE = 14;
const STOP_GIVE_RATIO = 0.12;
// The next one moves the row half as far as the fingers, so settling takes a real push.
const PUSH_RATIO = 0.5;
const SETTLE_OVERSHOOT = 80;
const SETTLE_WIDTH_RATIO = 0.75;
const CLOSE_TRAVEL = 20;
// Browsers do not report when the fingers lift, so a quiet wheel stands in for it.
const WHEEL_IDLE_MS = 140;
const SLIDE_MS = 220;

type SwipedRow = {
  item: HTMLElement;
  surface: HTMLElement;
  threadRef: ScopedThreadRef;
  canSnooze: boolean;
  /** Offset where the row rests with its actions showing. */
  openAt: number;
  /** Offset past which letting go settles the thread. */
  settleAt: number;
};
type Gesture =
  | { kind: "pending"; row: SwipedRow; sumX: number; sumY: number; notchesOnly: boolean }
  | {
      kind: "tracking";
      row: SwipedRow;
      startedOpen: boolean;
      /** How far the fingers have pulled the row left, before resistance. */
      pull: number;
      deltas: number[];
      travelX: number;
      travelY: number;
    }
  // Not a swipe, or one already decided: the rest of its events are ignored.
  | { kind: "ignored" };
type Reveal = { row: SwipedRow; offset: number; tracking: boolean; open: boolean };

function findSwipedRow(event: WheelEvent): SwipedRow | null {
  if (!(event.target instanceof Element)) return null;
  const item = event.target.closest<HTMLElement>("[data-settle-swipe]");
  const surface = item?.querySelector<HTMLElement>("[data-sidebar-row]");
  const threadRef = parseScopedThreadKey(item?.dataset.threadItem ?? "");
  if (!item || !surface || !threadRef) return null;
  const canSnooze = item.dataset.settleSwipe === "snooze";
  const openAt = canSnooze ? ACTION_WIDTH * 2 : ACTION_WIDTH;
  const settleAt = Math.min(item.clientWidth * SETTLE_WIDTH_RATIO, openAt + SETTLE_OVERSHOOT);
  return { item, surface, threadRef, canSnooze, openAt, settleAt };
}

function pullToOffset(row: SwipedRow, pull: number, startedOpen: boolean): number {
  const past = pull - row.openAt;
  if (past <= 0) return pull;
  if (!startedOpen) return row.openAt + Math.min(STOP_GIVE, past * STOP_GIVE_RATIO);
  return Math.min(row.openAt + past * PUSH_RATIO, row.item.clientWidth);
}

/**
 * A two-finger trackpad swipe from right to left on a thread row uncovers Snooze and Settle, like a
 * macOS list, and always stops there. A second swipe, well past them, settles the thread.
 */
export function SettleSwipe(props: {
  onSettle: (threadRef: ScopedThreadRef) => Promise<void>;
  onSnooze: (threadRef: ScopedThreadRef, preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  timestampFormat: TimestampFormat;
}) {
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const settle = useStableCallback(props.onSettle);
  const dismissHoverCard = useStableCallback(useDismissSharedTooltip());
  const controls = useRef<{ close: () => void; settle: (row: SwipedRow) => void } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window wheel, pointer and desktop gesture listeners track trackpad swipes
  useEffect(() => {
    let gesture: Gesture | null = null;
    let openRow: SwipedRow | null = null;
    let idleTimer: number | undefined;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

    const moveRow = (row: SwipedRow, offset: number, tracking: boolean) => {
      const { style } = row.surface;
      style.transition =
        tracking || reducedMotion.matches ? "none" : `transform ${SLIDE_MS}ms var(--ease-out)`;
      style.transform = offset === 0 ? "" : `translateX(${-offset}px)`;
      setReveal({ row, offset, tracking, open: openRow === row });
    };
    const rest = (row: SwipedRow, open: boolean) => {
      openRow = open ? row : null;
      row.item.toggleAttribute("data-swipe-open", open);
      if (!open) setSnoozeOpen(false);
      moveRow(row, open ? row.openAt : 0, false);
    };
    const close = () => {
      if (openRow) rest(openRow, false);
    };
    const settleRow = (row: SwipedRow) => {
      if (!row.item.isConnected) return;
      moveRow(row, row.item.clientWidth, false);
      // Still listed afterwards means the settle failed or the row was reused in its new place.
      void settle(row.threadRef).finally(() => rest(row, false));
    };
    controls.current = { close, settle: settleRow };

    // `momentum` is travel the fingers did not make, so it can open the actions but not settle.
    const release = (momentum: number) => {
      if (gesture?.kind === "tracking") {
        const { row, startedOpen, pull } = gesture;
        const pushed = pullToOffset(row, pull - momentum, startedOpen);
        if (startedOpen && pushed >= row.settleAt) settleRow(row);
        else rest(row, pull >= (startedOpen ? row.openAt - CLOSE_TRAVEL : row.openAt / 2));
      }
      gesture = { kind: "ignored" };
    };
    const finish = () => {
      release(0);
      gesture = null;
    };
    const cancel = () => {
      if (gesture?.kind === "tracking") rest(gesture.row, false);
      else close();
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
      if (gesture?.kind === "ignored") return;
      if (event.shiftKey || event.ctrlKey || event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) {
        return cancel();
      }
      if (gesture === null) {
        const row = findSwipedRow(event);
        if (openRow && openRow.item !== row?.item) close();
        if (row === null) {
          gesture = { kind: "ignored" };
          return;
        }
        gesture = { kind: "pending", row: openRow ?? row, sumX: 0, sumY: 0, notchesOnly: true };
      }
      const moved = event.deltaX !== 0 || event.deltaY !== 0;
      if (gesture.kind === "pending") {
        if (moved && !isMouseWheelNotch(event)) gesture.notchesOnly = false;
        gesture.sumX += event.deltaX;
        gesture.sumY += event.deltaY;
        const travelX = Math.abs(gesture.sumX);
        const travelY = Math.abs(gesture.sumY);
        if (travelX + travelY < SWIPE_AXIS_LOCK_DISTANCE) return;
        const { row, sumX } = gesture;
        const startedOpen = openRow === row;
        if (travelX <= travelY || isVerticalScroll(travelX, travelY)) return cancel();
        if (sumX < 0 && !startedOpen) return cancel();
        // A tilt wheel sends the same sideways deltas as a trackpad, but only in whole notches.
        if (gesture.notchesOnly) return;
        dismissHoverCard(row.surface);
        setSnoozeOpen(false);
        const pull = Math.max(0, (startedOpen ? row.openAt : 0) + sumX);
        gesture = { kind: "tracking", row, startedOpen, pull, deltas: [], travelX, travelY };
      } else {
        if (!moved) return release(0);
        gesture.travelX += Math.abs(event.deltaX);
        gesture.travelY += Math.abs(event.deltaY);
        if (isVerticalScroll(gesture.travelX, gesture.travelY)) return cancel();
        gesture.pull = Math.max(0, gesture.pull + event.deltaX);
        gesture.deltas = [...gesture.deltas.slice(1 - MOMENTUM_SAMPLE_SIZE), event.deltaX];
        if (isMomentumTail(gesture.deltas)) {
          return release(gesture.deltas.reduce((sum, delta) => sum + delta, 0));
        }
      }
      const { row, pull, startedOpen } = gesture;
      moveRow(row, pullToOffset(row, pull, startedOpen), true);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!openRow || !(event.target instanceof Element)) return;
      if (event.target.closest('[data-swipe-actions], [role="menu"]')) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("wheel", onWheel, { capture: true, passive: true });
    window.addEventListener("pointerdown", onPointerDown, { capture: true });
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      window.clearTimeout(idleTimer);
      const row = gesture?.kind === "tracking" ? gesture.row : openRow;
      row?.item.removeAttribute("data-swipe-open");
      row?.surface.style.removeProperty("transform");
      controls.current = null;
      unsubscribeBegin?.();
      unsubscribeEnd?.();
      window.removeEventListener("wheel", onWheel, { capture: true });
      window.removeEventListener("pointerdown", onPointerDown, { capture: true });
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, [dismissHoverCard, settle]);

  if (reveal === null || !reveal.row.item.isConnected) return null;
  const { row, offset, tracking, open } = reveal;
  const armed = offset >= row.settleAt;
  const actionClassName =
    "flex min-w-0 basis-0 cursor-pointer flex-col items-center justify-center gap-1 overflow-hidden text-2xs font-medium whitespace-nowrap text-white outline-none transition-[flex-grow] duration-200 ease-out motion-reduce:transition-none";
  return createPortal(
    <div
      data-swipe-actions=""
      inert={!open}
      className={cn(
        "absolute inset-y-0.5 right-0 flex justify-end overflow-hidden rounded-md",
        !tracking && "transition-[width] duration-220 ease-out motion-reduce:transition-none",
      )}
      style={{ width: offset }}
    >
      <div className="flex h-full w-full shrink-0" style={{ minWidth: row.openAt }}>
        {row.canSnooze ? (
          <Menu open={snoozeOpen} onOpenChange={setSnoozeOpen}>
            <MenuTrigger
              render={
                <button
                  type="button"
                  tabIndex={-1}
                  className={cn(actionClassName, "bg-info", armed ? "grow-0" : "grow")}
                />
              }
            >
              <ClockIcon className="size-4 shrink-0" />
              <T>Snooze</T>
            </MenuTrigger>
            <SnoozeMenuPopup
              open={snoozeOpen}
              timestampFormat={props.timestampFormat}
              environmentId={row.threadRef.environmentId}
              onSnooze={(preset) => {
                controls.current?.close();
                props.onSnooze(row.threadRef, preset);
              }}
            />
          </Menu>
        ) : null}
        <button
          type="button"
          tabIndex={-1}
          className={cn(actionClassName, "grow bg-success")}
          onClick={() => controls.current?.settle(row)}
        >
          <CircleCheckIcon className="size-4 shrink-0" />
          <T>Settle</T>
        </button>
      </div>
    </div>,
    row.item,
  );
}
