import { afterEach, describe, expect, test, vi } from "vitest";
import { emptyDraft, type PromptDraft } from "../composer/prompt";
import {
  appendPickedElementToDraft,
  attachSameOriginPicker,
  buildBridgeScriptSource,
  buildStableSelector,
  captureElementPreviewImage,
  collectElementInfo,
  extractVisibleTextSummary,
  formatPickedElementContext,
  getAccessibleSameOriginDocument,
  getBridgeScriptSnippet,
  getViteBridgePluginSnippet,
  INSPECTOR_UI_ATTR,
  isPasswordLikeInput,
  isSensitiveAttributeName,
  isValidPngBase64,
  MAX_OUTER_HTML_LENGTH,
  type PickedElementInfo,
  PREVIEW_INSPECTOR_PROTOCOL,
  postBridgeCommand,
  REDACTED_VALUE,
  redactSensitiveText,
  sanitizeElementHtml,
  sanitizeRawHtmlString,
  validateBridgeMessageEvent,
} from "./index";

// Valid 1x1 transparent PNG encoded as base64.
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function createDoc(html: string): Document {
  const doc = document.implementation.createHTMLDocument("Test");
  doc.body.innerHTML = html;
  return doc;
}

function makeRect(
  x: number,
  y: number,
  width: number,
  height: number,
): DOMRect {
  return {
    x,
    y,
    width,
    height,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    toJSON: () => ({}),
  };
}

function makeSamplePicked(
  overrides: Partial<PickedElementInfo> = {},
): PickedElementInfo {
  return {
    selector: '[data-testid="save-btn"]',
    tagName: "button",
    id: undefined,
    classes: ["btn-primary"],
    textSummary: "Save changes",
    outerHtml:
      '<button data-testid="save-btn" class="btn-primary">Save changes</button>',
    computedStyles: {
      display: "inline-flex",
      padding: "8px 16px",
      color: "rgb(255, 255, 255)",
      backgroundColor: "rgb(49, 94, 251)",
      fontSize: "14px",
      borderRadius: "8px",
    },
    boundingRect: { x: 120, y: 340, width: 96, height: 36 },
    pageUrl: "http://localhost:5173/dashboard",
    viewport: { width: 1280, height: 800 },
    previewImage: null,
    source: "same-origin",
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildStableSelector", () => {
  test("prefers unique data-testid, then stable id, then semantic classes", () => {
    const doc = createDoc(`
      <main id="app-root">
        <button data-testid="submit-order" id="btn-1" class="cta primary">Submit</button>
        <button id="cancel-order" class="secondary">Cancel</button>
        <button id=":r1:" class="css-9ab2f1 checkout-cta">Checkout</button>
      </main>
    `);

    const submitBtn = doc.querySelector(
      '[data-testid="submit-order"]',
    ) as Element;
    const cancelBtn = doc.querySelector("#cancel-order") as Element;
    const checkoutBtn = doc.querySelector(".checkout-cta") as Element;

    const submitSel = buildStableSelector(submitBtn);
    expect(submitSel).toBe('[data-testid="submit-order"]');
    expect(doc.querySelectorAll(submitSel)).toHaveLength(1);
    expect(doc.querySelector(submitSel)).toBe(submitBtn);

    const cancelSel = buildStableSelector(cancelBtn);
    expect(cancelSel).toBe("#cancel-order");
    expect(doc.querySelector(cancelSel)).toBe(cancelBtn);

    // Ephemeral React :r1: id and hashed css-* class are skipped in favor of semantic class.
    const checkoutSel = buildStableSelector(checkoutBtn);
    expect(checkoutSel).toBe("button.checkout-cta");
    expect(doc.querySelector(checkoutSel)).toBe(checkoutBtn);
  });

  test("disambiguates repeated siblings and duplicate data-testid with ancestor + nth-of-type path", () => {
    const doc = createDoc(`
      <div id="list-root">
        <ul class="menu">
          <li><span>Alpha</span></li>
          <li><span>Beta</span></li>
          <li><span>Gamma</span></li>
        </ul>
        <section class="cards">
          <div class="card"><button data-testid="action">Run 1</button></div>
          <div class="card"><button data-testid="action">Run 2</button></div>
        </section>
      </div>
    `);

    const secondLi = doc.querySelectorAll("li")[1];
    const liSel = buildStableSelector(secondLi);
    expect(liSel).toContain("li:nth-of-type(2)");
    expect(doc.querySelectorAll(liSel)).toHaveLength(1);
    expect(doc.querySelector(liSel)).toBe(secondLi);

    const secondAction = doc.querySelectorAll('[data-testid="action"]')[1];
    const actionSel = buildStableSelector(secondAction);
    expect(actionSel).toContain("nth-of-type(2)");
    expect(doc.querySelectorAll(actionSel)).toHaveLength(1);
    expect(doc.querySelector(actionSel)).toBe(secondAction);
  });
});

describe("sensitive field redaction and DOM truncation", () => {
  test("strictly redacts password input values, sensitive data-* attrs, inline tokens, and strips scripts", () => {
    const doc = createDoc(`
      <form id="login-form" data-token="tok_live_987654321" data-secret="my-secret" data-key="k-123" data-auth="auth-xyz" data-testid="login-form" data-keyboard="enabled" onclick="steal('abc')">
        <input type="password" name="pwd" value="SuperSecretPass!42" autocomplete="current-password" />
        <a href="https://api.local/cb?access_token=rawtoken999&tab=1">Continue</a>
        <p>Header: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig_9876543210</p>
        <p>Key: sk-proj-abcdef1234567890 password=hunter2</p>
        <script>window.__secret = "should-be-stripped";</script>
        <div ${INSPECTOR_UI_ATTR}="true">Overlay badge</div>
      </form>
    `);

    const form = doc.querySelector("#login-form") as Element;
    const pwdInput = doc.querySelector(
      'input[type="password"]',
    ) as HTMLInputElement;
    pwdInput.value = "RuntimeTypedSecret99";

    expect(isPasswordLikeInput(pwdInput)).toBe(true);
    expect(isSensitiveAttributeName("data-token")).toBe(true);
    expect(isSensitiveAttributeName("data-secret")).toBe(true);
    expect(isSensitiveAttributeName("data-key")).toBe(true);
    expect(isSensitiveAttributeName("data-auth")).toBe(true);
    expect(isSensitiveAttributeName("data-api-key")).toBe(true);
    expect(isSensitiveAttributeName("data-testid")).toBe(false);
    expect(isSensitiveAttributeName("data-keyboard")).toBe(false);

    const sanitizedFormHtml = sanitizeElementHtml(form);
    // Secrets must never appear anywhere in output.
    for (const secret of [
      "tok_live_987654321",
      "my-secret",
      "k-123",
      "auth-xyz",
      "SuperSecretPass!42",
      "RuntimeTypedSecret99",
      "rawtoken999",
      "eyJhbGciOiJIUzI1NiJ9",
      "sk-proj-abcdef1234567890",
      "hunter2",
      "should-be-stripped",
      "Overlay badge",
      "onclick",
    ]) {
      expect(sanitizedFormHtml, `leaked: ${secret}`).not.toContain(secret);
    }

    // Benign attributes and redaction placeholders are preserved.
    expect(sanitizedFormHtml).toContain('data-testid="login-form"');
    expect(sanitizedFormHtml).toContain('data-keyboard="enabled"');
    expect(sanitizedFormHtml).toContain(`data-token="${REDACTED_VALUE}"`);
    expect(sanitizedFormHtml).toContain(`data-secret="${REDACTED_VALUE}"`);
    expect(sanitizedFormHtml).toContain(`data-key="${REDACTED_VALUE}"`);
    expect(sanitizedFormHtml).toContain(`data-auth="${REDACTED_VALUE}"`);
    expect(sanitizedFormHtml).toContain(`value="${REDACTED_VALUE}"`);
    expect(sanitizedFormHtml).toContain("tab=1");

    // Password element directly picked has empty visible text summary and redacted value.
    expect(extractVisibleTextSummary(pwdInput)).toBe("");
    const pwdHtml = sanitizeElementHtml(pwdInput);
    expect(pwdHtml).toContain(`value="${REDACTED_VALUE}"`);
    expect(pwdHtml).not.toContain("SuperSecretPass!42");
    expect(pwdHtml).not.toContain("RuntimeTypedSecret99");

    // Visible text summary on form also redacts inline secrets and excludes script/overlay text.
    const formText = extractVisibleTextSummary(form);
    expect(formText).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(formText).not.toContain("sk-proj-abcdef1234567890");
    expect(formText).not.toContain("hunter2");
    expect(formText).not.toContain("should-be-stripped");
    expect(formText).not.toContain("Overlay badge");
    expect(formText).toContain(REDACTED_VALUE);
  });

  test("redacts inline secrets in plain strings and raw HTML strings", () => {
    const raw =
      "Authorization: Bearer abcdef1234567890; token=secret_val_99; url=http://localhost:3000?api_key=mykey123&ok=1";
    const redacted = redactSensitiveText(raw);
    expect(redacted).not.toContain("abcdef1234567890");
    expect(redacted).not.toContain("secret_val_99");
    expect(redacted).not.toContain("mykey123");
    expect(redacted).toContain("ok=1");

    const sanitizedRawHtml = sanitizeRawHtmlString(
      '<input type="password" value="topsecret" data-secret="s-1" /><script>alert(1)</script>',
    );
    expect(sanitizedRawHtml).not.toContain("topsecret");
    expect(sanitizedRawHtml).not.toContain("s-1");
    expect(sanitizedRawHtml).not.toContain("alert(1)");
    expect(sanitizedRawHtml).toContain(REDACTED_VALUE);
  });

  test("strictly truncates oversized DOM subtrees to maxLength", () => {
    const manyItems = Array.from(
      { length: 40 },
      (_, idx) =>
        `<div class="row-item-${idx}"><span>${"A".repeat(80)} item ${idx}</span></div>`,
    ).join("");
    const doc = createDoc(`<section id="huge">${manyItems}</section>`);
    const huge = doc.querySelector("#huge") as Element;

    const defaultTruncated = sanitizeElementHtml(huge);
    expect(defaultTruncated.length).toBeLessThanOrEqual(MAX_OUTER_HTML_LENGTH);

    const tightTruncated = sanitizeElementHtml(huge, 180);
    expect(tightTruncated.length).toBeLessThanOrEqual(180);
    expect(tightTruncated).toContain("<!-- truncated -->");
  });
});

describe("collectElementInfo, thumbnail degradation, formatting, and draft append", () => {
  test("collects element metadata and silently degrades thumbnail capture when canvas is unsupported or tainted", async () => {
    const doc = createDoc(`
      <button data-testid="hero-btn" style="display: inline-flex; padding: 8px 16px; border-radius: 6px; font-size: 14px;">
        Launch App
      </button>
    `);
    const btn = doc.querySelector('[data-testid="hero-btn"]') as HTMLElement;
    vi.spyOn(btn, "getBoundingClientRect").mockReturnValue(
      makeRect(24.4, 48.6, 110.2, 34.8),
    );

    const info = collectElementInfo(btn, {
      pageUrl: "http://localhost:5173/home",
    });
    expect(info.selector).toBe('[data-testid="hero-btn"]');
    expect(info.tagName).toBe("button");
    expect(info.textSummary).toBe("Launch App");
    expect(info.boundingRect).toEqual({ x: 24, y: 49, width: 110, height: 35 });
    expect(info.computedStyles.display).toBe("inline-flex");
    expect(info.computedStyles.padding).toBe("8px 16px");
    expect(info.computedStyles.borderRadius).toBe("6px");
    expect(info.computedStyles.fontSize).toBe("14px");

    // In jsdom without canvas implementation, thumbnail capture silently returns null without throwing.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    await expect(
      captureElementPreviewImage(
        info.boundingRect,
        info.outerHtml,
        info.computedStyles,
      ),
    ).resolves.toBeNull();

    // Zero-size element also degrades silently to null.
    await expect(
      captureElementPreviewImage(
        { x: 0, y: 0, width: 0, height: 0 },
        info.outerHtml,
        info.computedStyles,
      ),
    ).resolves.toBeNull();

    // Tainted canvas (SecurityError from toDataURL) degrades silently to null.
    const fakeCtx = {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      fakeCtx,
    );
    const toDataUrlSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "toDataURL")
      .mockImplementation(() => {
        throw new Error("SecurityError: tainted canvas");
      });
    const origImage = globalThis.Image;
    class ImmediateImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_val: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", ImmediateImage);
    try {
      await expect(
        captureElementPreviewImage(
          info.boundingRect,
          info.outerHtml,
          info.computedStyles,
        ),
      ).resolves.toBeNull();

      // Valid PNG data URL succeeds and returns bounded PNG metadata.
      toDataUrlSpy.mockReturnValue(
        `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
      );
      await expect(
        captureElementPreviewImage(
          info.boundingRect,
          info.outerHtml,
          info.computedStyles,
        ),
      ).resolves.toMatchObject({
        mimeType: "image/png",
        dataBase64: SAMPLE_PNG_BASE64,
        width: 110,
        height: 35,
      });
    } finally {
      vi.stubGlobal("Image", origImage);
    }

    expect(isValidPngBase64(SAMPLE_PNG_BASE64)).toBe(true);
    expect(isValidPngBase64("not-a-png-base64")).toBe(false);
    expect(isValidPngBase64("data:image/svg+xml;base64,PHN2Zz4=")).toBe(false);
  });

  test("formatPickedElementContext generates structured Markdown with safe code fences and optional note", () => {
    const picked = makeSamplePicked({
      outerHtml: "<pre>```code```</pre>",
    });

    const withNote = formatPickedElementContext(
      picked,
      "Move right by 8px and match color above",
    );
    expect(withNote).toContain("## Selected Preview Element");
    expect(withNote).toContain("`http://localhost:5173/dashboard`");
    expect(withNote).toContain("viewport 1280×800");
    expect(withNote).toContain('`[data-testid="save-btn"]`');
    expect(withNote).toContain("`x=120, y=340, width=96, height=36`");
    expect(withNote).toContain("display: inline-flex");
    // Dynamic fence uses 4 backticks because outerHtml contains triple backticks.
    expect(withNote).toContain("````html");
    expect(withNote).toContain(
      "**Requested Change**: Move right by 8px and match color above",
    );

    const withoutNote = formatPickedElementContext(picked);
    expect(withoutNote).not.toContain("**Requested Change**");
  });

  test("appendPickedElementToDraft preserves existing draft, attaches valid PNG thumbnail, and respects image cap", () => {
    const pickedWithPng = makeSamplePicked({
      previewImage: {
        mimeType: "image/png",
        dataBase64: SAMPLE_PNG_BASE64,
        width: 96,
        height: 36,
      },
    });

    const existing: PromptDraft = {
      text: "Check the header first.",
      images: [],
      files: [{ id: "f1", path: "src/App.tsx", name: "App.tsx" }],
    };

    const res = appendPickedElementToDraft(
      existing,
      pickedWithPng,
      "Make it rounded",
    );
    expect(res.imageAttached).toBe(true);
    expect(res.imageSkippedByLimit).toBe(false);
    expect(res.draft.text).toContain("Check the header first.");
    expect(res.draft.text).toContain('[data-testid="save-btn"]');
    expect(res.draft.text).toContain("Make it rounded");
    expect(res.draft.files).toEqual(existing.files);
    expect(res.draft.images).toHaveLength(1);
    expect(res.draft.images[0]).toMatchObject({
      name: "preview-button.png",
      mimeType: "image/png",
      dataBase64: SAMPLE_PNG_BASE64,
    });

    // Respects maxImages cap without dropping existing attachments.
    const fullDraft: PromptDraft = {
      ...emptyDraft,
      images: Array.from({ length: 2 }, (_, idx) => ({
        id: `img-${idx}`,
        name: `img-${idx}.png`,
        mimeType: "image/png",
        dataBase64: SAMPLE_PNG_BASE64,
      })),
    };
    const capped = appendPickedElementToDraft(fullDraft, pickedWithPng, "", {
      maxImages: 2,
    });
    expect(capped.imageAttached).toBe(false);
    expect(capped.imageSkippedByLimit).toBe(true);
    expect(capped.draft.images).toHaveLength(2);
  });

  test("attachSameOriginPicker highlights on hover, captures click, handles Escape, and cleans up DOM", () => {
    const doc = createDoc(`<button data-testid="pick-me">Click Me</button>`);
    const button = doc.querySelector(
      '[data-testid="pick-me"]',
    ) as HTMLButtonElement;
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue(
      makeRect(10, 20, 80, 30),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

    const pageClickSpy = vi.fn();
    button.addEventListener("click", pageClickSpy);

    const onPick = vi.fn();
    const onCancel = vi.fn();
    const detach = attachSameOriginPicker(doc, {
      pageUrl: "http://localhost:5173/",
      onPick,
      onCancel,
    });

    expect(doc.documentElement.style.cursor).toBe("crosshair");
    expect(doc.querySelectorAll(`[${INSPECTOR_UI_ATTR}="true"]`)).toHaveLength(
      2,
    );

    button.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    button.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );

    expect(pageClickSpy).not.toHaveBeenCalled();
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick.mock.calls[0][0]).toMatchObject({
      selector: '[data-testid="pick-me"]',
      tagName: "button",
      textSummary: "Click Me",
      source: "same-origin",
    });

    doc.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(onCancel).toHaveBeenCalledTimes(1);

    detach();
    expect(doc.documentElement.style.cursor).toBe("");
    expect(doc.querySelectorAll(`[${INSPECTOR_UI_ATTR}="true"]`)).toHaveLength(
      0,
    );
  });
});

describe("postMessage inspector bridge validation and snippets", () => {
  test("accepts valid local braid:preview-inspector/v1 messages and re-sanitizes picked payloads", () => {
    const fakeSource = {} as MessageEventSource;

    const readyRes = validateBridgeMessageEvent(
      {
        origin: "http://localhost:5173",
        source: fakeSource,
        data: {
          protocol: PREVIEW_INSPECTOR_PROTOCOL,
          type: "ready",
          pageUrl: "http://localhost:5173/settings",
        },
      },
      {
        expectedSource: fakeSource,
        expectedUrl: "http://localhost:5173/dashboard",
      },
    );
    expect(readyRes).toEqual({
      ok: true,
      origin: "http://localhost:5173",
      message: {
        protocol: PREVIEW_INSPECTOR_PROTOCOL,
        type: "ready",
        pageUrl: "http://localhost:5173/settings",
      },
    });

    const pickedRes = validateBridgeMessageEvent(
      {
        origin: "http://127.0.0.1:4173",
        source: fakeSource,
        data: {
          protocol: PREVIEW_INSPECTOR_PROTOCOL,
          type: "picked",
          payload: {
            selector: "#save-btn",
            tagName: "BUTTON",
            classes: ["primary"],
            textSummary: "Save token=secret_xyz_123",
            outerHtml:
              '<button id="save-btn" data-secret="leaked-secret"><input type="password" value="pw123" /></button>',
            computedStyles: {
              display: "flex",
              padding: "6px 12px",
              unknownProp: "ignored",
            },
            boundingRect: { x: 12.2, y: 34.7, width: 88.4, height: 32.1 },
            viewport: { width: 1280, height: 800 },
            pageUrl: "https://evil.example.com/spoof",
            previewImage: {
              mimeType: "image/png",
              dataBase64: SAMPLE_PNG_BASE64,
              width: 88,
              height: 32,
            },
          },
        },
      },
      {
        expectedSource: fakeSource,
        expectedUrl: "http://127.0.0.1:4173/app",
      },
    );

    expect(pickedRes.ok).toBe(true);
    if (pickedRes.ok && pickedRes.message.type === "picked") {
      const p = pickedRes.message.payload;
      expect(p.selector).toBe("#save-btn");
      expect(p.tagName).toBe("button");
      expect(p.source).toBe("bridge");
      // Host re-redacted both textSummary and outerHtml.
      expect(p.textSummary).not.toContain("secret_xyz_123");
      expect(p.outerHtml).not.toContain("leaked-secret");
      expect(p.outerHtml).not.toContain("pw123");
      expect(p.outerHtml).toContain(REDACTED_VALUE);
      // Spoofed external pageUrl falls back to validated expectedUrl.
      expect(p.pageUrl).toBe("http://127.0.0.1:4173/app");
      // Only whitelisted computed styles are retained.
      expect(p.computedStyles).toEqual({
        display: "flex",
        padding: "6px 12px",
      });
      expect(p.previewImage?.dataBase64).toBe(SAMPLE_PNG_BASE64);
    }
  });

  test("strictly rejects unknown protocol, wrong source, mismatched origin, and non-local origins", () => {
    const expectedSource = {} as MessageEventSource;
    const otherSource = {} as MessageEventSource;
    const baseData = {
      protocol: PREVIEW_INSPECTOR_PROTOCOL,
      type: "ready",
    };

    // Unknown protocol
    expect(
      validateBridgeMessageEvent(
        {
          origin: "http://localhost:5173",
          source: expectedSource,
          data: { protocol: "other:protocol/v1", type: "ready" },
        },
        { expectedSource, expectedUrl: "http://localhost:5173/" },
      ),
    ).toEqual({ ok: false, reason: "invalid-protocol" });

    // Wrong source
    expect(
      validateBridgeMessageEvent(
        {
          origin: "http://localhost:5173",
          source: otherSource,
          data: baseData,
        },
        { expectedSource, expectedUrl: "http://localhost:5173/" },
      ),
    ).toEqual({ ok: false, reason: "source-mismatch" });

    // Mismatched local origin (different port)
    expect(
      validateBridgeMessageEvent(
        {
          origin: "http://localhost:3000",
          source: expectedSource,
          data: baseData,
        },
        { expectedSource, expectedUrl: "http://localhost:5173/" },
      ),
    ).toEqual({ ok: false, reason: "origin-mismatch" });

    // Non-local external origin when previewing local page
    expect(
      validateBridgeMessageEvent(
        {
          origin: "https://evil.example.com",
          source: expectedSource,
          data: baseData,
        },
        { expectedSource, expectedUrl: "http://localhost:5173/" },
      ),
    ).toEqual({ ok: false, reason: "non-local-origin" });

    // Non-local external preview URL is completely disallowed even if origin matches
    expect(
      validateBridgeMessageEvent(
        {
          origin: "https://example.com",
          source: expectedSource,
          data: baseData,
        },
        { expectedSource, expectedUrl: "https://example.com/page" },
      ),
    ).toEqual({ ok: false, reason: "non-local-url" });

    // Null/opaque origin rejected
    expect(
      validateBridgeMessageEvent(
        {
          origin: "null",
          source: expectedSource,
          data: baseData,
        },
        { expectedSource, expectedUrl: "http://localhost:5173/" },
      ),
    ).toEqual({ ok: false, reason: "invalid-origin" });
  });

  test("postBridgeCommand targets validated local origin only and bridge snippets are dev-guarded", () => {
    const postMessage = vi.fn();
    const fakeIframe = {
      contentWindow: { postMessage },
    } as unknown as HTMLIFrameElement;

    expect(
      postBridgeCommand(fakeIframe, "http://localhost:5173/app", "start"),
    ).toBe(true);
    expect(postMessage).toHaveBeenCalledWith(
      { protocol: PREVIEW_INSPECTOR_PROTOCOL, type: "start" },
      "http://localhost:5173",
    );

    postMessage.mockClear();
    expect(
      postBridgeCommand(fakeIframe, "https://example.com/docs", "start"),
    ).toBe(false);
    expect(postMessage).not.toHaveBeenCalled();

    const scriptSnippet = getBridgeScriptSnippet();
    expect(scriptSnippet).toContain("<script>");
    expect(scriptSnippet).toContain(PREVIEW_INSPECTOR_PROTOCOL);
    expect(buildBridgeScriptSource()).toContain('"[REDACTED]"');

    const viteSnippet = getViteBridgePluginSnippet();
    expect(viteSnippet).toContain('apply: "serve"');
    expect(viteSnippet).toContain("transformIndexHtml");
    expect(viteSnippet).toContain(PREVIEW_INSPECTOR_PROTOCOL);

    expect(
      getAccessibleSameOriginDocument(null, "http://localhost:5173/"),
    ).toBeNull();
  });
});
