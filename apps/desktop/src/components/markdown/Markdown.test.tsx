import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, test } from "vitest";
import { TooltipProvider } from "../ui";
import { CodeBlock, Markdown } from "./Markdown";

afterEach(cleanup);

function renderWithProvider(children: ReactNode) {
  return render(<TooltipProvider>{children}</TooltipProvider>);
}

describe("Markdown", () => {
  test("renders GFM tables, task lists and a copyable fenced code block", () => {
    renderWithProvider(
      <Markdown>{`## Result

| Item | Status |
| --- | --- |
| Reducer | \`done\` |

- [x] pure reducer
- [ ] benchmark

\`\`\`typescript
const value = 1;
\`\`\`
`}</Markdown>,
    );

    expect(screen.getByRole("table")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Result" })).toBeTruthy();
    expect(screen.getByText("pure reducer")).toBeTruthy();
    expect(screen.getByText("typescript")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制代码" })).toBeTruthy();
  });

  test("collapses long code blocks and expands on demand", () => {
    const code = Array.from(
      { length: 30 },
      (_, index) => `const line${index + 1} = ${index + 1};`,
    ).join("\n");
    renderWithProvider(<CodeBlock code={code} language="typescript" />);

    const expand = screen.getByRole("button", {
      name: "展开全部 30 行",
    });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(expand);
    expect(screen.getByRole("button", { name: "收起代码" })).toBeTruthy();
  });

  test("opens inline file paths through the Files callback", () => {
    const opened: string[] = [];
    renderWithProvider(
      <Markdown onOpenFile={(path) => opened.push(path)}>
        {
          "Updated `src/auth/login.ts` and [tests/login.spec.ts](tests/login.spec.ts)."
        }
      </Markdown>,
    );

    fireEvent.click(screen.getByRole("button", { name: "src/auth/login.ts" }));
    fireEvent.click(
      screen.getByRole("button", { name: "tests/login.spec.ts" }),
    );
    expect(opened).toEqual(["src/auth/login.ts", "tests/login.spec.ts"]);
  });

  test("strips line anchors from relative and file URI links", () => {
    const opened: string[] = [];
    renderWithProvider(
      <Markdown onOpenFile={(path) => opened.push(path)}>
        {
          "See [math.js](file:///C:/work/repo/src/math.js#L5-L7) and [readme](README.md#L10)."
        }
      </Markdown>,
    );

    fireEvent.click(screen.getByRole("button", { name: "math.js" }));
    fireEvent.click(screen.getByRole("button", { name: "readme" }));
    expect(opened).toEqual(["C:/work/repo/src/math.js", "README.md"]);
  });
});
