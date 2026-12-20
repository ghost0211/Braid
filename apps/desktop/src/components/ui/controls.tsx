import * as RadixSwitch from "@radix-ui/react-switch";
import * as RadixTooltip from "@radix-ui/react-tooltip";
import clsx from "clsx";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { shortcutLabel } from "../../lib/platform";

/** Shared action control. */
export function Button({
  className,
  type = "button",
  variant = "default",
  ...props
}: ComponentProps<"button"> & {
  variant?: "default" | "ghost" | "primary" | "danger";
}) {
  return (
    <button
      type={type}
      className={clsx("ui-button", `ui-button--${variant}`, className)}
      {...props}
    />
  );
}

export const TooltipProvider = RadixTooltip.Provider;

/** Adds a focusable hover label to a control. Mount TooltipProvider at the app root. */
export function Tooltip({
  children,
  content,
  side = "bottom",
}: {
  children: ReactElement;
  content: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
}) {
  return (
    <RadixTooltip.Root>
      <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
      <RadixTooltip.Portal>
        <RadixTooltip.Content className="ui-tooltip" side={side} sideOffset={5}>
          {content}
        </RadixTooltip.Content>
      </RadixTooltip.Portal>
    </RadixTooltip.Root>
  );
}

/** Icon-only action with a tooltip and an accessible name. */
export function IconButton({
  label,
  className,
  ...props
}: ComponentProps<typeof Button> & { label: string }) {
  return (
    <Tooltip content={label}>
      <Button
        variant="ghost"
        {...props}
        aria-label={label}
        className={clsx("ui-icon-button", className)}
      />
    </Tooltip>
  );
}

export function Input({ className, ...props }: ComponentProps<"input">) {
  return <input className={clsx("ui-input", className)} {...props} />;
}

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea className={clsx("ui-input", className)} {...props} />;
}

export function Switch({
  className,
  ...props
}: ComponentProps<typeof RadixSwitch.Root>) {
  return (
    <RadixSwitch.Root
      type="button"
      className={clsx("ui-switch", className)}
      {...props}
    >
      <RadixSwitch.Thumb className="ui-switch-thumb" />
    </RadixSwitch.Root>
  );
}

export function Kbd({ className, children, ...props }: ComponentProps<"kbd">) {
  return (
    <kbd className={clsx("ui-kbd", className)} {...props}>
      {typeof children === "string" ? shortcutLabel(children) : children}
    </kbd>
  );
}

export function Chip({ className, ...props }: ComponentProps<"span">) {
  return <span className={clsx("ui-chip", className)} {...props} />;
}

export function EmptyState({
  icon,
  title,
  children,
}: {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="ui-empty">
      {icon}
      <h2>{title}</h2>
      {children}
    </div>
  );
}

export function Skeleton({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      aria-hidden="true"
      className={clsx("ui-skeleton", className)}
      {...props}
    />
  );
}
