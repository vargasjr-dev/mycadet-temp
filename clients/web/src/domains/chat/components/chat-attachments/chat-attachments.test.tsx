/**
 * Tests for the composer's paperclip trigger. The picker mechanics it delegates
 * to (refocus on close, the iOS focus fallback, input attributes) are covered
 * by `use-attachment-file-picker.test.tsx`; what is asserted here is the
 * button's own contract: how it renders, when it is disabled, that it opens the
 * picker, and that it forwards the selection to its callback.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";

import { selectFiles } from "@/domains/chat/components/chat-attachments/attachment-test-helpers";
import { AttachFileButton } from "@/domains/chat/components/chat-attachments/chat-attachments";

import type {
  FailedAttachmentUpload,
  PathReferenceAttachment,
  PendingAttachmentUpload,
  UploadedAttachment,
} from "@/domains/chat/composer-store";

afterEach(() => {
  cleanup();
});

function renderButton(
  props: Partial<Parameters<typeof AttachFileButton>[0]> = {},
) {
  const onFilesSelected = mock((_files: FileList) => {});
  const result = render(
    <AttachFileButton onFilesSelected={onFilesSelected} {...props} />,
  );
  const input = result.container.querySelector(
    'input[type="file"]',
  ) as HTMLInputElement;
  const button = result.getByLabelText("Attach file") as HTMLButtonElement;
  return { ...result, onFilesSelected, input, button };
}

describe("AttachFileButton", () => {
  test("renders an icon trigger over a hidden multi-file input", () => {
    const { button, input } = renderButton();

    expect(button.querySelector("svg")).not.toBeNull();
    expect(button.getAttribute("title")).toBe("Attach file");
    expect(input).not.toBeNull();
    expect(input.multiple).toBe(true);
  });

  test("takes a tooltip override while keeping its accessible name", () => {
    const { button } = renderButton({ title: "Attach to this message" });

    expect(button.getAttribute("title")).toBe("Attach to this message");
    expect(button.getAttribute("aria-label")).toBe("Attach file");
  });

  test("disables the trigger when disabled", () => {
    const { button } = renderButton({ disabled: true });

    expect(button.disabled).toBe(true);
  });

  test("opens the picker on click", () => {
    const { button, input } = renderButton();
    const clicked = mock(() => {});
    input.addEventListener("click", clicked);

    fireEvent.click(button);

    expect(clicked).toHaveBeenCalledTimes(1);
  });

  test("forwards the picked files to onFilesSelected", () => {
    const { input, onFilesSelected } = renderButton();

    const picked = selectFiles(input, [
      new File(["hi"], "note.txt", { type: "text/plain" }),
    ]);

    expect(onFilesSelected).toHaveBeenCalledTimes(1);
    expect(onFilesSelected.mock.calls[0]?.[0]).toBe(picked);
  });
});

// merged from clients/web/src/domains/chat/components/chat-attachments/chat-attachments-strip.test.tsx
/**
 * Tests for the composer's attachment strip: which attachments the mobile
 * composer shows as chat_attachments_strip__tiles, which keep the chip there, and that desktop keeps
 * the chip for all of them.
 *
 * Mounted with `@testing-library/react` (happy-dom, see
 * `clients/web/test-setup.ts`) against the real chips, the real tile and the
 * real preview modal, so what is asserted is the strip's actual dispatch
 * rather than a stub's.
 */

afterEach(() => {
  cleanup();
});

const chat_attachments_strip__PREVIEW_URL = "data:image/png;base64,AAAA";
const chat_attachments_strip__SECOND_PREVIEW_URL = "data:image/png;base64,BBBB";

function chat_attachments_strip__uploaded(
  overrides: Partial<UploadedAttachment> = {},
): UploadedAttachment {
  return {
    kind: "chat_attachments_strip__uploaded",
    localId: "local-1",
    id: "att-1",
    filename: "photo.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 1_024,
    previewUrl: chat_attachments_strip__PREVIEW_URL,
    ...overrides,
  };
}

function chat_attachments_strip__uploading(
  overrides: Partial<PendingAttachmentUpload> = {},
): PendingAttachmentUpload {
  return {
    kind: "chat_attachments_strip__uploading",
    localId: "local-2",
    filename: "shot.png",
    mimeType: "image/png",
    sizeBytes: 2_048,
    ...overrides,
  };
}

function chat_attachments_strip__failed(
  overrides: Partial<FailedAttachmentUpload> = {},
): FailedAttachmentUpload {
  return {
    kind: "chat_attachments_strip__failed",
    localId: "local-3",
    filename: "broken.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 512,
    error: "Upload chat_attachments_strip__failed",
    ...overrides,
  };
}

function chat_attachments_strip__pathReference(
  overrides: Partial<PathReferenceAttachment> = {},
): PathReferenceAttachment {
  return {
    kind: "path-reference",
    localId: "local-4",
    filename: "project",
    path: "/Users/example/project",
    ...overrides,
  };
}

function chat_attachments_strip__renderStrip(
  attachments: ChatAttachment[],
  props: Partial<Parameters<typeof ChatAttachmentsStrip>[0]> = {},
) {
  const onRemove = mock((_localId: string) => {});
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const result = render(
    <QueryClientProvider client={client}>
      <ChatAttachmentsStrip
        attachments={attachments}
        onRemove={onRemove}
        {...props}
      />
    </QueryClientProvider>,
  );
  return { ...result, onRemove };
}

/** The scrolling row itself, which is the strip's first rendered element. */
function chat_attachments_strip__stripRow(container: HTMLElement): HTMLElement {
  return container.firstElementChild as HTMLElement;
}

function chat_attachments_strip__tiles(): Element[] {
  return Array.from(document.querySelectorAll('[data-slot="attachment-tile"]'));
}

describe("ChatAttachmentsStrip chat_attachments_strip__tiles", () => {
  test("shows an chat_attachments_strip__uploaded image as a tile with no caption", () => {
    const { container } = chat_attachments_strip__renderStrip(
      [chat_attachments_strip__uploaded()],
      { tileImages: true },
    );

    expect(
      chat_attachments_strip__stripRow(container).hasAttribute(
        "data-owns-horizontal-scroll",
      ),
    ).toBe(true);
    expect(chat_attachments_strip__tiles()).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Preview photo.jpg" }),
    ).toBeTruthy();
    // The chip is what carries a filename; the tile identifies the attachment
    // by the picture alone.
    expect(screen.queryByText("photo.jpg")).toBeNull();
  });

  test("shows an image still chat_attachments_strip__uploading as a spinner tile", () => {
    chat_attachments_strip__renderStrip([chat_attachments_strip__uploading()], {
      tileImages: true,
    });

    expect(chat_attachments_strip__tiles()).toHaveLength(1);
    expect(
      screen.getByRole("img", { name: "Uploading shot.png" }),
    ).toBeTruthy();
    expect(screen.queryByText("shot.png")).toBeNull();
  });

  test("shows an image whose type is a generic blob as a tile", () => {
    chat_attachments_strip__renderStrip(
      [
        chat_attachments_strip__uploading({
          filename: "photo.jpg",
          mimeType: "application/octet-stream",
        }),
      ],
      { tileImages: true },
    );

    expect(chat_attachments_strip__tiles()).toHaveLength(1);
    expect(
      screen.getByRole("img", { name: "Uploading photo.jpg" }),
    ).toBeTruthy();
  });

  test("keeps the chip for a non-image attachment", () => {
    chat_attachments_strip__renderStrip(
      [
        chat_attachments_strip__uploaded({
          filename: "report.pdf",
          mimeType: "application/pdf",
          previewUrl: null,
        }),
      ],
      { tileImages: true },
    );

    expect(chat_attachments_strip__tiles()).toHaveLength(0);
    expect(screen.getByText("report.pdf")).toBeTruthy();
  });

  test("keeps the chip for an image with no decodable preview", () => {
    chat_attachments_strip__renderStrip(
      [chat_attachments_strip__uploaded({ previewUrl: null })],
      { tileImages: true },
    );

    expect(chat_attachments_strip__tiles()).toHaveLength(0);
    expect(screen.getByText("photo.jpg")).toBeTruthy();
  });

  test("falls back to the chip when the tile preview cannot decode", () => {
    chat_attachments_strip__renderStrip([chat_attachments_strip__uploaded()], {
      tileImages: true,
    });

    const image = document.querySelector('[data-slot="attachment-tile"] img');
    expect(image).toBeTruthy();

    fireEvent.error(image as HTMLImageElement);

    expect(chat_attachments_strip__tiles()).toHaveLength(0);
    expect(screen.getByText("photo.jpg")).toBeTruthy();
  });

  test("keeps the folder row for a path reference", () => {
    chat_attachments_strip__renderStrip(
      [chat_attachments_strip__pathReference()],
      { tileImages: true },
    );

    expect(chat_attachments_strip__tiles()).toHaveLength(0);
    expect(screen.getByText("project")).toBeTruthy();
    expect(screen.getByText("/Users/example/project")).toBeTruthy();
  });

  test("keeps the error chip for a chat_attachments_strip__failed image upload", () => {
    chat_attachments_strip__renderStrip([chat_attachments_strip__failed()], {
      tileImages: true,
    });

    expect(chat_attachments_strip__tiles()).toHaveLength(0);
    expect(screen.getByText("broken.jpg")).toBeTruthy();
    expect(screen.getByText("Dismiss")).toBeTruthy();
  });

  test("removes the attachment the tile's control names", () => {
    const { onRemove } = chat_attachments_strip__renderStrip(
      [chat_attachments_strip__uploaded()],
      { tileImages: true },
    );

    fireEvent.click(screen.getByRole("button", { name: "Remove photo.jpg" }));
    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onRemove).toHaveBeenCalledWith("local-1");
  });

  // Every removal control in the strip wears the guard, so a tap on any of
  // them leaves the textarea focused and the mobile row standing.
  const PRESS_GUARD_CASES: Array<{
    what: string;
    attachment: ChatAttachment;
    control: string;
  }> = [
    {
      what: "the tile",
      attachment: chat_attachments_strip__uploaded(),
      control: "Remove photo.jpg",
    },
    {
      what: "a chip",
      attachment: chat_attachments_strip__uploaded({
        filename: "report.pdf",
        mimeType: "application/pdf",
        previewUrl: null,
      }),
      control: "Remove report.pdf",
    },
    {
      what: "an chat_attachments_strip__uploading chip",
      attachment: chat_attachments_strip__uploading({
        filename: "report.pdf",
        mimeType: "application/pdf",
      }),
      control: "Cancel upload of report.pdf",
    },
    {
      what: "a path reference",
      attachment: chat_attachments_strip__pathReference(),
      control: "Remove project",
    },
    {
      what: "a chat_attachments_strip__failed upload",
      attachment: chat_attachments_strip__failed(),
      control: "Remove broken.jpg",
    },
  ];

  for (const { what, attachment, control } of PRESS_GUARD_CASES) {
    test(`routes the composer's press guard to ${what}`, () => {
      const pressGuard = mock(() => {});
      chat_attachments_strip__renderStrip([attachment], {
        tileImages: true,
        pressGuard,
      });

      fireEvent.mouseDown(screen.getByRole("button", { name: control }));
      expect(pressGuard).toHaveBeenCalledTimes(1);
    });
  }

  test("opens the preview modal from the tile image", () => {
    chat_attachments_strip__renderStrip([chat_attachments_strip__uploaded()], {
      tileImages: true,
    });

    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Preview photo.jpg" }));

    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByAltText("photo.jpg").getAttribute("src")).toBe(
      chat_attachments_strip__PREVIEW_URL,
    );
  });

  test("moves between the attached photos inside the lightbox", () => {
    chat_attachments_strip__renderStrip(
      [
        chat_attachments_strip__uploaded(),
        chat_attachments_strip__uploaded({
          localId: "local-5",
          id: "att-2",
          filename: "second.jpg",
          previewUrl: chat_attachments_strip__SECOND_PREVIEW_URL,
        }),
      ],
      { tileImages: true },
    );

    fireEvent.click(screen.getByRole("button", { name: "Preview photo.jpg" }));
    expect(screen.getByAltText("photo.jpg")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Next attachment" }));
    expect(screen.getByAltText("second.jpg").getAttribute("src")).toBe(
      chat_attachments_strip__SECOND_PREVIEW_URL,
    );
  });
});

describe("ChatAttachmentsStrip chips", () => {
  test("keeps the chip for every attachment without the tile opt-in", () => {
    const { container } = chat_attachments_strip__renderStrip([
      chat_attachments_strip__uploaded(),
      chat_attachments_strip__uploading(),
    ]);

    expect(chat_attachments_strip__tiles()).toHaveLength(0);
    expect(screen.getByText("photo.jpg")).toBeTruthy();
    expect(screen.getByText("shot.png")).toBeTruthy();
    expect(chat_attachments_strip__stripRow(container).className).toContain(
      "pt-2",
    );
    // Desktop rows are all one height, so nothing overrides the stretch.
    expect(chat_attachments_strip__stripRow(container).className).not.toContain(
      "items-start",
    );
  });

  test("falls back to the kind icon when a chip preview cannot decode", () => {
    chat_attachments_strip__renderStrip([chat_attachments_strip__uploaded()]);

    const image = screen.getByRole("img", { name: "photo.jpg" });
    fireEvent.error(image.querySelector("img") as HTMLImageElement);

    expect(screen.queryByRole("img", { name: "photo.jpg" })).toBeNull();
    // The chip is still the chip, so the file is still named.
    expect(screen.getByText("photo.jpg")).toBeTruthy();
  });

  test("opens the row's top inset for a tile row", () => {
    const { container } = chat_attachments_strip__renderStrip(
      [chat_attachments_strip__uploaded()],
      { tileImages: true },
    );

    expect(chat_attachments_strip__stripRow(container).className).toContain(
      "pt-3",
    );
    // A chip beside a 100px tile keeps its own height.
    expect(chat_attachments_strip__stripRow(container).className).toContain(
      "items-start",
    );
  });

  test("keeps the stretch for a mobile row with no tile in it", () => {
    const { container } = chat_attachments_strip__renderStrip(
      [chat_attachments_strip__pathReference()],
      { tileImages: true },
    );

    // The card inset still applies; only the alignment is keyed on a tile.
    expect(chat_attachments_strip__stripRow(container).className).toContain(
      "pt-3",
    );
    expect(chat_attachments_strip__stripRow(container).className).not.toContain(
      "items-start",
    );
  });
});
