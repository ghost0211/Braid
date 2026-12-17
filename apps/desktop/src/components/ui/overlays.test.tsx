import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Button, TooltipProvider } from "./controls";
import {
  ContextMenu,
  Dialog,
  DialogFooter,
  DropdownMenu,
  Select,
} from "./overlays";
import { SecondarySidebar } from "./SecondarySidebar";

beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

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

test("Dialog supports backward-compatible default sizing, sm/md/lg presets, and DialogFooter", () => {
  const { rerender } = render(
    <Dialog.Root open>
      <Dialog.Content aria-describedby={undefined}>
        <Dialog.Title>默认弹窗</Dialog.Title>
        <DialogFooter data-testid="footer">
          <Button>确定</Button>
        </DialogFooter>
      </Dialog.Content>
    </Dialog.Root>,
  );

  const defaultDialog = screen.getByRole("dialog", { name: "默认弹窗" });
  expect(defaultDialog.classList.contains("ui-dialog")).toBe(true);
  expect(defaultDialog.getAttribute("data-size")).toBeNull();
  const footer = screen.getByTestId("footer");
  expect(footer.classList.contains("dialog-actions")).toBe(true);
  expect(footer.classList.contains("ui-dialog-footer")).toBe(true);

  for (const size of ["sm", "md", "lg"] as const) {
    rerender(
      <Dialog.Root open>
        <Dialog.Content size={size} aria-describedby={undefined}>
          <Dialog.Title>{`尺寸-${size}`}</Dialog.Title>
          <Dialog.Footer>
            <Button>关闭</Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog.Root>,
    );
    const sized = screen.getByRole("dialog", { name: `尺寸-${size}` });
    expect(sized.getAttribute("data-size")).toBe(size);
    expect(sized.classList.contains(`ui-dialog--${size}`)).toBe(true);
  }
});

test("Select forwards id and className and updates value via keyboard/option click", async () => {
  const onValueChange = vi.fn();
  render(
    <>
      <label htmlFor="demo-select">周期</label>
      <Select
        id="demo-select"
        className="custom-select"
        label="周期"
        value="daily"
        onValueChange={onValueChange}
        options={[
          { value: "daily", label: "每天" },
          { value: "weekly", label: "每周" },
        ]}
      />
    </>,
  );

  const trigger = screen.getByLabelText("周期");
  expect(trigger.id).toBe("demo-select");
  expect(trigger.classList.contains("custom-select")).toBe(true);
  expect(trigger.getAttribute("role")).toBe("combobox");

  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: "每周" }));
  expect(onValueChange).toHaveBeenCalledWith("weekly");
});

test("Select inside an open Dialog updates value on option click", async () => {
  const onValueChange = vi.fn();
  render(
    <Dialog.Root open>
      <Dialog.Content aria-describedby={undefined}>
        <Dialog.Title>编辑周期</Dialog.Title>
        <Select
          label="周期状态"
          value="active"
          onValueChange={onValueChange}
          options={[
            { value: "active", label: "当前周期" },
            { value: "manual", label: "手动归档" },
          ]}
        />
      </Dialog.Content>
    </Dialog.Root>,
  );

  const trigger = screen.getByRole("combobox", { name: "周期状态" });
  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: "手动归档" }));
  expect(onValueChange).toHaveBeenCalledWith("manual");
});

function SecondarySidebarHarness({
  items,
  onTitleClick,
  onCreate,
}: {
  items: readonly string[];
  onTitleClick: () => void;
  onCreate: () => void;
}) {
  const [query, setQuery] = useState("");
  const filtered = items.filter((item) =>
    item.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <TooltipProvider>
      <SecondarySidebar
        id="demo-sidebar"
        ariaLabel="示例侧栏"
        title="示例列表"
        onTitleClick={onTitleClick}
        search={{
          query,
          onQueryChange: setQuery,
          toggleLabel: "搜索示例",
          inputLabel: "搜索示例",
          placeholder: "按名称筛选",
          clearLabel: "清空搜索",
        }}
        primaryAction={{
          label: "新建条目",
          variant: "elevated",
          onClick: onCreate,
        }}
        isEmpty={filtered.length === 0}
        emptyMessage="暂无匹配项"
        footer={<span>底栏区域</span>}
      >
        {filtered.map((item) => (
          <button key={item} type="button">
            {item}
          </button>
        ))}
      </SecondarySidebar>
    </TooltipProvider>
  );
}

test("SecondarySidebar manages collapsible search, Escape clearing, primary action, and empty state", () => {
  const onTitleClick = vi.fn();
  const onCreate = vi.fn();

  render(
    <SecondarySidebarHarness
      items={["Alpha", "Beta"]}
      onTitleClick={onTitleClick}
      onCreate={onCreate}
    />,
  );
  const sidebar = screen.getByRole("complementary", { name: "示例侧栏" });
  expect(sidebar.id).toBe("demo-sidebar");

  fireEvent.click(within(sidebar).getByRole("button", { name: "示例列表" }));
  expect(onTitleClick).toHaveBeenCalledTimes(1);

  fireEvent.click(within(sidebar).getByRole("button", { name: "新建条目" }));
  expect(onCreate).toHaveBeenCalledTimes(1);

  // Open search, filter to empty state, clear via Escape, close via second Escape.
  fireEvent.click(within(sidebar).getByRole("button", { name: "搜索示例" }));
  const searchbox = within(sidebar).getByRole("searchbox", {
    name: "搜索示例",
  });
  fireEvent.change(searchbox, { target: { value: "zzz" } });
  expect(within(sidebar).getByText("暂无匹配项")).toBeTruthy();

  fireEvent.keyDown(searchbox, { key: "Escape" });
  expect((searchbox as HTMLInputElement).value).toBe("");
  expect(within(sidebar).getByText("Alpha")).toBeTruthy();

  fireEvent.keyDown(searchbox, { key: "Escape" });
  expect(
    within(sidebar).queryByRole("searchbox", { name: "搜索示例" }),
  ).toBeNull();
  expect(within(sidebar).getByText("底栏区域")).toBeTruthy();
});
