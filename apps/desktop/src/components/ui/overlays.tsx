import * as RadixContextMenu from "@radix-ui/react-context-menu";
import * as RadixDialog from "@radix-ui/react-dialog";
import * as RadixDropdownMenu from "@radix-ui/react-dropdown-menu";
import * as RadixPopover from "@radix-ui/react-popover";
import * as RadixScrollArea from "@radix-ui/react-scroll-area";
import * as RadixSelect from "@radix-ui/react-select";
import * as RadixTabs from "@radix-ui/react-tabs";
import clsx from "clsx";
import { Check, ChevronDown } from "lucide-react";
import type {
  ComponentProps,
  PointerEventHandler,
  ReactNode,
  PointerEvent as ReactPointerEvent,
} from "react";
import { useRef } from "react";

/**
 * Prevents Radix menu items from firing a synthetic click on `pointerup` when
 * `pointerdown` did not originate on that item (e.g. a fast click on a titlebar
 * menu trigger whose pointer drifts slightly downward onto the first item before
 * button release). Normal clicks (`pointerdown` -> `pointerup` -> `click`) and
 * keyboard activation remain unaffected.
 */
function useMenuItemPointerGuard<E extends HTMLElement>(
  onPointerDown?: PointerEventHandler<E>,
  onPointerUp?: PointerEventHandler<E>,
  onPointerCancel?: PointerEventHandler<E>,
) {
  const pointerDownRef = useRef(false);
  return {
    onPointerDown: (event: ReactPointerEvent<E>) => {
      if (event.button === 0) {
        pointerDownRef.current = true;
      }
      onPointerDown?.(event);
    },
    onPointerUp: (event: ReactPointerEvent<E>) => {
      const hadPointerDown = pointerDownRef.current;
      pointerDownRef.current = false;
      onPointerUp?.(event);
      if (!hadPointerDown) {
        event.preventDefault();
      }
    },
    onPointerCancel: (event: ReactPointerEvent<E>) => {
      pointerDownRef.current = false;
      onPointerCancel?.(event);
    },
  };
}

function DropdownMenuItem({
  className,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  ...props
}: ComponentProps<typeof RadixDropdownMenu.Item>) {
  const pointerGuard = useMenuItemPointerGuard(
    onPointerDown,
    onPointerUp,
    onPointerCancel,
  );
  return (
    <RadixDropdownMenu.Item
      {...props}
      {...pointerGuard}
      className={clsx("ui-menu-item", className)}
    />
  );
}

function DropdownMenuCheckboxItem({
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  ...props
}: ComponentProps<typeof RadixDropdownMenu.CheckboxItem>) {
  const pointerGuard = useMenuItemPointerGuard(
    onPointerDown,
    onPointerUp,
    onPointerCancel,
  );
  return <RadixDropdownMenu.CheckboxItem {...props} {...pointerGuard} />;
}

function DropdownMenuRadioItem({
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  ...props
}: ComponentProps<typeof RadixDropdownMenu.RadioItem>) {
  const pointerGuard = useMenuItemPointerGuard(
    onPointerDown,
    onPointerUp,
    onPointerCancel,
  );
  return <RadixDropdownMenu.RadioItem {...props} {...pointerGuard} />;
}

function ContextMenuItem({
  className,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  ...props
}: ComponentProps<typeof RadixContextMenu.Item>) {
  const pointerGuard = useMenuItemPointerGuard(
    onPointerDown,
    onPointerUp,
    onPointerCancel,
  );
  return (
    <RadixContextMenu.Item
      {...props}
      {...pointerGuard}
      className={clsx("ui-menu-item", className)}
    />
  );
}

function ContextMenuCheckboxItem({
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  ...props
}: ComponentProps<typeof RadixContextMenu.CheckboxItem>) {
  const pointerGuard = useMenuItemPointerGuard(
    onPointerDown,
    onPointerUp,
    onPointerCancel,
  );
  return <RadixContextMenu.CheckboxItem {...props} {...pointerGuard} />;
}

function ContextMenuRadioItem({
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  ...props
}: ComponentProps<typeof RadixContextMenu.RadioItem>) {
  const pointerGuard = useMenuItemPointerGuard(
    onPointerDown,
    onPointerUp,
    onPointerCancel,
  );
  return <RadixContextMenu.RadioItem {...props} {...pointerGuard} />;
}

/** Radix menu primitives with portalled, themed content. */
export const DropdownMenu = {
  ...RadixDropdownMenu,
  Item: DropdownMenuItem,
  CheckboxItem: DropdownMenuCheckboxItem,
  RadioItem: DropdownMenuRadioItem,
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
  Item: ContextMenuItem,
  CheckboxItem: ContextMenuCheckboxItem,
  RadioItem: ContextMenuRadioItem,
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
