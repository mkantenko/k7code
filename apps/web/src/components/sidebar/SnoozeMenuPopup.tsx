import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { T, useMessages } from "gt-react";

import { requestCustomSnooze } from "../customSnoozeDialogStore";
import { pickSnoozePreset, resolveSnoozePresets, type SnoozePreset } from "../Sidebar.snooze";
import { MenuItem, MenuItemDetail, MenuPopup, MenuSeparator } from "../ui/menu";

export function SnoozeMenuPopup(props: {
  open: boolean;
  onSnooze: (preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  timestampFormat: TimestampFormat;
  environmentId: EnvironmentId;
  /** Set while the thread shows Woke: the menu leads with Dismiss. */
  onDismissWoke?: (() => void) | null;
}) {
  const { open, onSnooze, timestampFormat, environmentId, onDismissWoke } = props;
  const messages = useMessages();
  const presets = open
    ? // oxlint-disable-next-line react/purity -- Presets are resolved only while the menu is open, so each opening reads a fresh time.
      resolveSnoozePresets(new Date(), timestampFormat, environmentId, messages)
    : [];
  return (
    <MenuPopup side="bottom" align="end">
      {onDismissWoke ? (
        <>
          <MenuItem
            onClick={(event) => {
              event.stopPropagation();
              onDismissWoke();
            }}
          >
            <T>Dismiss Woke notification</T>
          </MenuItem>
          <MenuSeparator />
        </>
      ) : null}
      {presets.map((preset) => (
        <MenuItem
          key={preset.id}
          onClick={(event) => {
            event.stopPropagation();
            const picked = pickSnoozePreset(
              presets,
              preset.id,
              timestampFormat,
              environmentId,
              messages,
            );
            if (picked) onSnooze(picked);
          }}
        >
          {preset.label}
          <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
        </MenuItem>
      ))}
      {presets.length > 0 ? <MenuSeparator /> : null}
      <MenuItem
        onClick={async (event) => {
          event.stopPropagation();
          const choice = await requestCustomSnooze();
          if (choice) onSnooze(choice);
        }}
      >
        <T>Custom…</T>
      </MenuItem>
    </MenuPopup>
  );
}
