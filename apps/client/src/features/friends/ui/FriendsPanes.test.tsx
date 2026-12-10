import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { api } from "@/shared/api";
import { showToast } from "@/shared/ui";
import type {
  FriendEntry,
  RequestEntry,
  VisitorFriendEntry,
} from "../model/types";
import { VisitorFriendsModal } from "./VisitorFriendsModal";
import { PersonList } from "./PersonList";
import { FriendRow } from "./PersonRows";
import { RequestsPane } from "./RequestsPane";

// @ts-expect-error - act support flag in vitest browserless DOM environment
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("framer-motion", () => ({
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
  motion: new Proxy(
    {},
    {
      get:
        (_target, tag: string) =>
        ({
          children,
          layout: _layout,
          layoutId: _layoutId,
          initial: _initial,
          animate: _animate,
          exit: _exit,
          transition: _transition,
          ...rest
        }: Record<string, unknown> & { children?: React.ReactNode }) =>
          React.createElement(tag, rest, children),
    },
  ),
}));

vi.mock("@/languages", () => ({
  useTranslation: () => ({
    locale: "en",
    t: (key: string, vars?: Record<string, string | number>) =>
      vars ? `${key}:${Object.values(vars).join(",")}` : key,
  }),
}));

vi.mock("@/shared/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      listProfileFriends: vi.fn(),
      sendFriendRequest: vi.fn(),
    },
  };
});

vi.mock("@/shared/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/ui")>()),
  showToast: vi.fn(),
}));

vi.mock("./FriendsModalShell", () => ({
  FriendsModalShell: ({
    open,
    children,
  }: {
    open: boolean;
    children: React.ReactNode;
  }) => (open ? children : null),
}));

const person = (id: string) => ({ id, username: id, displayName: id });
const request = (id: string): RequestEntry => ({
  user: person(id),
  createdAt: "2026-11-20T00:00:00Z",
});
const friend = (id: string): FriendEntry => ({
  user: person(id),
  since: "2026-03-05T00:00:00Z",
});

function page(
  id: string,
  nextCursor: string | null = null,
  friendship: VisitorFriendEntry["friendship"] = "none",
) {
  return {
    items: [
      { ...friend(id), user: { ...person(id), avatarUrl: null }, friendship },
    ],
    total: 1,
    nextCursor,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("friends panes", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const press = (matcher: (el: HTMLButtonElement) => boolean) => {
    const button = [...container.querySelectorAll("button")].find(matcher);
    expect(button).toBeTruthy();
    act(() => button?.click());
  };

  it("runs the right action for each request button", () => {
    const handlers = {
      onAccept: vi.fn(),
      onDecline: vi.fn(),
      onCancel: vi.fn(),
      onRetry: vi.fn(),
    };
    act(() =>
      root.render(
        <RequestsPane
          incoming={[{ entry: request("greyrock"), accepted: false }]}
          outgoing={[request("lofi")]}
          status="ready"
          {...handlers}
        />,
      ),
    );
    press((el) => el.textContent === "friends.accept");
    press((el) => el.getAttribute("aria-label") === "friends.decline");
    press((el) => el.textContent === "friends.cancel");
    expect(handlers.onAccept).toHaveBeenCalledWith("greyrock");
    expect(handlers.onDecline).toHaveBeenCalledWith("greyrock");
    expect(handlers.onCancel).toHaveBeenCalledWith("lofi");
  });

  it("explains an empty requests tab and counts only pending incoming", () => {
    const noop = vi.fn();
    const props = {
      status: "ready" as const,
      onAccept: noop,
      onDecline: noop,
      onCancel: noop,
      onUndo: noop,
      onRetry: noop,
    };
    act(() =>
      root.render(<RequestsPane incoming={[]} outgoing={[]} {...props} />),
    );
    expect(container.textContent).toContain("friends.empty_requests_title");
    act(() =>
      root.render(
        <RequestsPane
          incoming={[
            { entry: request("a"), accepted: false },
            { entry: request("b"), accepted: true },
          ]}
          outgoing={[]}
          {...props}
        />,
      ),
    );
    expect(container.textContent).toContain("friends.section_incoming1");
  });

  it("filters friends as you type and says when nobody matches", () => {
    const items = [friend("madk1d"), friend("anna"), friend("greyrock")];
    act(() =>
      root.render(
        <PersonList
          items={items}
          personOf={(entry) => entry.user}
          renderRow={(entry) => (
            <FriendRow key={entry.user.id} entry={entry} onRemove={vi.fn()} />
          )}
          status="ready"
          hasMore={false}
          onLoadMore={vi.fn()}
          onRetry={vi.fn()}
          emptyTitle="empty"
          emptyText="text"
        />,
      ),
    );
    const input = container.querySelector("input") as HTMLInputElement;
    const type = (value: string) =>
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )?.set;
        setter?.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    expect(container.textContent).toContain("madk1d");
    type("ann");
    expect(container.textContent).toContain("anna");
    expect(container.textContent).not.toContain("madk1d");
    type("zzz");
    expect(container.textContent).toContain("friends.empty_search");
  });

  const renderVisitor = (profileRef: string, open = true) =>
    act(async () => {
      root.render(
        <VisitorFriendsModal
          open={open}
          profileRef={profileRef}
          ownerName={profileRef}
          onOpenProfile={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

  it("ignores an initial load from a previous profile", async () => {
    const previous = deferred<ReturnType<typeof page>>();
    vi.mocked(api.listProfileFriends)
      .mockReset()
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce(page("current-friend"));

    await renderVisitor("previous");
    await renderVisitor("current");
    await act(async () => previous.resolve(page("previous-friend")));

    expect(container.textContent).toContain("current-friend");
    expect(container.textContent).not.toContain("previous-friend");
  });

  it("does not append an old page or unlock the current pagination", async () => {
    const previous = deferred<ReturnType<typeof page>>();
    const current = deferred<ReturnType<typeof page>>();
    const list = vi
      .mocked(api.listProfileFriends)
      .mockReset()
      .mockResolvedValueOnce(page("previous-first", "previous-next"))
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce(page("current-first", "current-next"))
      .mockReturnValueOnce(current.promise);
    const scrollToEnd = () => {
      const scroller = container
        .querySelector("input")
        ?.closest("label")?.nextElementSibling;
      expect(scroller).toBeTruthy();
      act(() => scroller?.dispatchEvent(new Event("scroll")));
    };

    await renderVisitor("previous");
    scrollToEnd();
    await renderVisitor("current");
    scrollToEnd();
    await act(async () => previous.resolve(page("previous-extra")));
    scrollToEnd();
    await act(async () => current.resolve(page("current-extra")));

    expect(list.mock.calls).toEqual([
      ["previous", { limit: 50 }],
      ["previous", { limit: 50, cursor: "previous-next" }],
      ["current", { limit: 50 }],
      ["current", { limit: 50, cursor: "current-next" }],
    ]);
    expect(container.textContent).toContain("current-extra");
    expect(container.textContent).not.toContain("previous-extra");
  });

  it("ignores a mutation failure from a closed instance of the same profile", async () => {
    const pending =
      deferred<Awaited<ReturnType<typeof api.sendFriendRequest>>>();
    vi.mocked(api.sendFriendRequest)
      .mockReset()
      .mockReturnValueOnce(pending.promise);
    vi.mocked(showToast).mockClear();
    vi.mocked(api.listProfileFriends)
      .mockReset()
      .mockResolvedValueOnce(page("shared-friend"))
      .mockResolvedValueOnce(page("shared-friend", null, "friends"));

    await renderVisitor("profile");
    press((el) => el.getAttribute("aria-label") === "common.add");
    expect(api.sendFriendRequest).toHaveBeenCalledWith("shared-friend");
    await renderVisitor("profile", false);
    await renderVisitor("profile");
    await act(async () => pending.reject(new Error("late failure")));

    expect(
      container.querySelector('[aria-label="profile.friend_status"]'),
    ).not.toBeNull();
    expect(container.querySelector('[aria-label="common.add"]')).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
  });

  it("asks the list for more while a search is open and pages remain", () => {
    const onLoadMore = vi.fn();
    act(() =>
      root.render(
        <PersonList
          items={[friend("a")]}
          personOf={(entry) => entry.user}
          renderRow={(entry) => (
            <FriendRow key={entry.user.id} entry={entry} onRemove={vi.fn()} />
          )}
          status="ready"
          hasMore
          onLoadMore={onLoadMore}
          onRetry={vi.fn()}
          emptyTitle="empty"
          emptyText="text"
        />,
      ),
    );
    expect(onLoadMore).not.toHaveBeenCalled();
    const input = container.querySelector("input") as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(input, "x");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onLoadMore).toHaveBeenCalled();
  });
});
