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
  isMouseWheelNotch,
  isVerticalScroll,
  SWIPE_AXIS_LOCK_DISTANCE,
} from "../HistorySwipeNavigation";
import type { SnoozePreset } from "../Sidebar.snooze";
import { Menu, MenuTrigger } from "../ui/menu";
import { useDismissSharedTooltip } from "../ui/shared-tooltip";
import { SnoozeMenuPopup } from "./SnoozeMenuPopup";

const ACTION_WIDTH = 64;
// The row catches at the open actions: the fingers travel this far before it moves on.
const CATCH_TRAVEL = 24;
const CATCH_GIVE_RATIO = 0.1;
// From there it trails the fingers a little, so settling takes a real push.
const PUSH_RATIO = 0.8;
// Pull past the open actions counts at most this fast (px/ms), so a light flick stays caught.
const MAX_PUSH_SPEED = 1.2;
const SETTLE_OVERSHOOT = 56;
const SETTLE_WIDTH_RATIO = 0.75;
const CLOSE_TRAVEL = 20;
// Browsers do not report when the fingers lift, so a quiet wheel stands in for it.
const WHEEL_IDLE_MS = 140;
const SLIDE_MS = 220;
const COAST_WINDOW_MS = 120;

// Demo only: `?swipe=one` keeps just Settle on this browser, `?swipe=two` brings Snooze back.
const VARIANT_KEY = "t3code:swipe-demo";
const requestedVariant = new URLSearchParams(window.location.search).get("swipe");
if (requestedVariant) window.localStorage.setItem(VARIANT_KEY, requestedVariant);
const settleOnly = window.localStorage.getItem(VARIANT_KEY) === "one";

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
type SpeedSample = { time: number; speed: number };
type Gesture =
  | { kind: "pending"; row: SwipedRow; sumX: number; sumY: number; notchesOnly: boolean }
  | {
      kind: "tracking";
      row: SwipedRow;
      startedOpen: boolean;
      /** How far the fingers have pulled the row left, before resistance. */
      pull: number;
      samples: SpeedSample[];
      time: number;
      coastingSince: number | null;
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
  const canSnooze = !settleOnly && item.dataset.settleSwipe === "snooze";
  const openAt = canSnooze ? ACTION_WIDTH * 2 : ACTION_WIDTH;
  const settleAt = Math.min(item.clientWidth * SETTLE_WIDTH_RATIO, openAt + SETTLE_OVERSHOOT);
  return { item, surface, threadRef, canSnooze, openAt, settleAt };
}

function pullToOffset(row: SwipedRow, pull: number): number {
  const past = pull - row.openAt;
  if (past <= 0) return pull;
  const caught = Math.min(past, CATCH_TRAVEL) * CATCH_GIVE_RATIO;
  const pushed = Math.max(0, past - CATCH_TRAVEL) * PUSH_RATIO;
  return Math.min(row.openAt + caught + pushed, row.item.clientWidth);
}

/**
 * Whether recent speeds fall along a smooth exponential, as momentum does after the fingers lift.
 * Fits speed over time because browsers merge wheel events, which makes single deltas jump.
 */
function isCoasting(samples: readonly SpeedSample[]): boolean {
  const last = samples.at(-1);
  if (samples.length < 4 || !last || last.time - samples[0]!.time < COAST_WINDOW_MS * 0.7) {
    return false;
  }
  if (samples.some(({ speed }) => speed <= 0)) return false;
  const points = samples.map(({ time, speed }) => ({ x: time - last.time, y: Math.log(speed) }));
  const meanX = points.reduce((sum, { x }) => sum + x, 0) / points.length;
  const meanY = points.reduce((sum, { y }) => sum + y, 0) / points.length;
  const varX = points.reduce((sum, { x }) => sum + (x - meanX) ** 2, 0);
  const slope = points.reduce((sum, { x, y }) => sum + (x - meanX) * (y - meanY), 0) / varX;
  const misfit = points.reduce((sum, { x, y }) => sum + (y - meanY - slope * (x - meanX)) ** 2, 0);
  return slope < -0.001 && slope > -0.015 && Math.sqrt(misfit / points.length) < 0.1;
}

/**
 * A two-finger trackpad swipe from right to left on a thread row uncovers Snooze and Settle, like a
 * macOS list, and catches there. Pushing on well past them settles the thread.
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
    let slideTimer: number | undefined;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

    const moveRow = (row: SwipedRow, offset: number, tracking: boolean) => {
      const { style } = row.surface;
      style.transition =
        tracking || reducedMotion.matches ? "none" : `transform ${SLIDE_MS}ms var(--ease-out)`;
      style.transform = offset === 0 ? "" : `translateX(${-offset}px)`;
      // Out of the pointer's reach, the row drops its own hover Snooze and Settle beside these.
      style.pointerEvents = "none";
      setReveal({ row, offset, tracking, open: openRow === row });
    };
    const rest = (row: SwipedRow, open: boolean) => {
      openRow = open ? row : null;
      row.item.toggleAttribute("data-swipe-open", open);
      if (!open) setSnoozeOpen(false);
      moveRow(row, open ? row.openAt : 0, false);
      if (open) return;
      slideTimer = window.setTimeout(() => {
        const moving = gesture?.kind === "tracking" && gesture.row.surface === row.surface;
        if (!moving && openRow?.surface !== row.surface) row.surface.style.pointerEvents = "";
      }, SLIDE_MS);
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

    const release = () => {
      if (gesture?.kind === "tracking") {
        const { row, startedOpen, pull } = gesture;
        if (pullToOffset(row, pull) >= row.settleAt) settleRow(row);
        else rest(row, pull >= (startedOpen ? row.openAt - CLOSE_TRAVEL : row.openAt / 2));
      }
      gesture = { kind: "ignored" };
    };
    const finish = () => {
      release();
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
        gesture = {
          kind: "tracking",
          row,
          startedOpen,
          pull,
          samples: [],
          time: event.timeStamp,
          coastingSince: null,
          travelX,
          travelY,
        };
      } else {
        if (!moved) return release();
        gesture.travelX += Math.abs(event.deltaX);
        gesture.travelY += Math.abs(event.deltaY);
        if (isVerticalScroll(gesture.travelX, gesture.travelY)) return cancel();
        const time = event.timeStamp;
        const elapsed = Math.min(50, Math.max(4, time - gesture.time));
        gesture.time = time;
        gesture.samples = [
          ...gesture.samples.filter((sample) => time - sample.time <= COAST_WINDOW_MS),
          { time, speed: event.deltaX / elapsed },
        ];
        if (isCoasting(gesture.samples)) {
          // Fingers slowing down can look the same for a moment, so hold still before deciding.
          gesture.coastingSince ??= time;
          if (time - gesture.coastingSince > COAST_WINDOW_MS) release();
          return;
        }
        gesture.coastingSince = null;
        const { openAt } = gesture.row;
        const toOpen = Math.min(event.deltaX, Math.max(0, openAt - gesture.pull));
        const push = Math.min(event.deltaX - toOpen, MAX_PUSH_SPEED * elapsed);
        gesture.pull = Math.max(0, gesture.pull + toOpen + push);
      }
      moveRow(gesture.row, pullToOffset(gesture.row, gesture.pull), true);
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
      window.clearTimeout(slideTimer);
      const row = gesture?.kind === "tracking" ? gesture.row : openRow;
      row?.item.removeAttribute("data-swipe-open");
      row?.surface.style.removeProperty("transform");
      row?.surface.style.removeProperty("pointer-events");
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
