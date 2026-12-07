import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ContextMenu, DropdownMenu } from "./overlays";

afterEach(cleanup);

test("dropdown and context menu items inherit menu styling and retain caller props", async () => {
  const select = vi.fn();
  render(
    <>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>下拉菜单</DropdownMenu.Trigger>
        <DropdownMenu.Content>
          <DropdownMenu.Item onSelect={select}>下拉菜单项</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
      <ContextMenu.Root>
        <ContextMenu.Trigger>右键菜单</ContextMenu.Trigger>
        <ContextMenu.Content>
          <ContextMenu.Item className="custom-item">
            右键菜单项
          </ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Root>
    </>,
  );

  fireEvent.pointerDown(screen.getByRole("button", { name: "下拉菜单" }), {
    button: 0,
    ctrlKey: false,
  });
  const dropdownItem = await screen.findByRole("menuitem", {
    name: "下拉菜单项",
  });
  expect(dropdownItem.classList.contains("ui-menu-item")).toBe(true);
  fireEvent.click(dropdownItem);
  expect(select).toHaveBeenCalledTimes(1);

  fireEvent.contextMenu(screen.getByText("右键菜单"));
  const contextItem = await screen.findByRole("menuitem", {
    name: "右键菜单项",
  });
  expect([...contextItem.classList]).toEqual(["ui-menu-item", "custom-item"]);
});
