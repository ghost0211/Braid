import * as RadixContextMenu from "@radix-ui/react-context-menu";
import * as RadixDialog from "@radix-ui/react-dialog";
import * as RadixDropdownMenu from "@radix-ui/react-dropdown-menu";
import * as RadixPopover from "@radix-ui/react-popover";
import * as RadixScrollArea from "@radix-ui/react-scroll-area";
import * as RadixSelect from "@radix-ui/react-select";
import * as RadixTabs from "@radix-ui/react-tabs";
import clsx from "clsx";
import { Check, ChevronDown } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

/** Radix menu primitives with portalled, themed content. */
export const DropdownMenu = {
  ...RadixDropdownMenu,
  Item: ({
    className,
    ...props
  }: ComponentProps<typeof RadixDropdownMenu.Item>) => (
    <RadixDropdownMenu.Item
      {...props}
      className={clsx("ui-menu-item", className)}
    />
  ),
  Content: ({
    className,
    sideOffset = 4,
    ...props
  }: ComponentProps<typeof RadixDropdownMenu.Content>) => (
    <RadixDropdownMenu.Portal>
      <RadixDropdownMenu.Content
        {...props}
        sideOffset={sideOffset}
        className={clsx("ui-menu", className)}
      />
    </RadixDropdownMenu.Portal>
  ),
};

export const ContextMenu = {
  ...RadixContextMenu,
  Item: ({
    className,
    ...props
  }: ComponentProps<typeof RadixContextMenu.Item>) => (
    <RadixContextMenu.Item
      {...props}
      className={clsx("ui-menu-item", className)}
    />
  ),
  Content: ({
    className,
    ...props
  }: ComponentProps<typeof RadixContextMenu.Content>) => (
    <RadixContextMenu.Portal>
      <RadixContextMenu.Content
        {...props}
        className={clsx("ui-menu", className)}
      />
    </RadixContextMenu.Portal>
  ),
};

export const Popover = {
  ...RadixPopover,
  Content: ({
    className,
    sideOffset = 4,
    ...props
  }: ComponentProps<typeof RadixPopover.Content>) => (
    <RadixPopover.Portal>
      <RadixPopover.Content
        {...props}
        sideOffset={sideOffset}
        className={clsx("ui-popover", className)}
      />
    </RadixPopover.Portal>
  ),
};

export type DialogSize = "sm" | "md" | "lg";

/** Standardized right-aligned action bar for dialog modals. */
export function DialogFooter({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      {...props}
      className={clsx("dialog-actions", "ui-dialog-footer", className)}
    />
  );
}

export const Dialog = {
  ...RadixDialog,
  Content: ({
    className,
    size,
    ...props
  }: ComponentProps<typeof RadixDialog.Content> & {
    size?: DialogSize;
  }) => (
    <RadixDialog.Portal>
      <RadixDialog.Overlay className="ui-overlay" />
      <RadixDialog.Content
        {...props}
        data-size={size}
        className={clsx("ui-dialog", size && `ui-dialog--${size}`, className)}
      />
    </RadixDialog.Portal>
  ),
  Footer: DialogFooter,
};

export const Tabs = {
  ...RadixTabs,
  List: ({ className, ...props }: ComponentProps<typeof RadixTabs.List>) => (
    <RadixTabs.List {...props} className={clsx("ui-tabs-list", className)} />
  ),
  Trigger: ({
    className,
    ...props
  }: ComponentProps<typeof RadixTabs.Trigger>) => (
    <RadixTabs.Trigger
      {...props}
      className={clsx("ui-tabs-trigger", className)}
    />
  ),
};

/** A labelled Radix select for flat options. */
export function Select({
  id,
  label,
  options,
  placeholder,
  className,
  contentClassName,
  ...props
}: ComponentProps<typeof RadixSelect.Root> & {
  id?: string;
  label: string;
  placeholder?: string;
  className?: string;
  contentClassName?: string;
  options: readonly { value: string; label: string }[];
}) {
  return (
    <RadixSelect.Root {...props}>
      <RadixSelect.Trigger
        id={id}
        className={clsx("ui-button ui-select", className)}
        aria-label={label}
      >
        <RadixSelect.Value placeholder={placeholder} />
        <RadixSelect.Icon asChild>
          <ChevronDown size={14} aria-hidden="true" />
        </RadixSelect.Icon>
      </RadixSelect.Trigger>
      <RadixSelect.Portal>
        <RadixSelect.Content
          className={clsx("ui-menu", contentClassName)}
          position="popper"
          sideOffset={4}
        >
          <RadixSelect.ScrollUpButton className="ui-select-scroll">
            ⌃
          </RadixSelect.ScrollUpButton>
          <RadixSelect.Viewport>
            {options.map((option) => (
              <RadixSelect.Item
                key={option.value}
                value={option.value}
                className="ui-menu-item"
              >
                <RadixSelect.ItemText>{option.label}</RadixSelect.ItemText>
                <RadixSelect.ItemIndicator>
                  <Check size={14} aria-hidden="true" />
                </RadixSelect.ItemIndicator>
              </RadixSelect.Item>
            ))}
          </RadixSelect.Viewport>
          <RadixSelect.ScrollDownButton className="ui-select-scroll">
            ⌄
          </RadixSelect.ScrollDownButton>
        </RadixSelect.Content>
      </RadixSelect.Portal>
    </RadixSelect.Root>
  );
}

export function ScrollArea({
  children,
  className,
  scrollbars = "vertical",
  ...props
}: ComponentProps<typeof RadixScrollArea.Root> & {
  children: ReactNode;
  scrollbars?: "vertical" | "both";
}) {
  return (
    <RadixScrollArea.Root {...props} className={clsx("ui-scroll", className)}>
      <RadixScrollArea.Viewport className="ui-scroll-viewport">
        {children}
      </RadixScrollArea.Viewport>
      <RadixScrollArea.Scrollbar
        className="ui-scrollbar"
        orientation="vertical"
      >
        <RadixScrollArea.Thumb className="ui-scroll-thumb" />
      </RadixScrollArea.Scrollbar>
      {scrollbars === "both" && (
        <>
          <RadixScrollArea.Scrollbar
            className="ui-scrollbar"
            orientation="horizontal"
          >
            <RadixScrollArea.Thumb className="ui-scroll-thumb" />
          </RadixScrollArea.Scrollbar>
          <RadixScrollArea.Corner />
        </>
      )}
    </RadixScrollArea.Root>
  );
}
