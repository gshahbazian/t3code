import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { MessageId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  collectAssistantCitations,
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Its own file: after other app tests, the shell never lists the second thread, so the switch would remount the view.
it("an unsaved citation comment survives leaving the thread and coming back", async () => {
  const cited = threadWithHistory("thread-citation-cited", 1);
  const empty = threadWithHistory("thread-citation-empty", 1);
  using _environment = installFakeEnvironment([cited, empty]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const citation = {
    version: 1 as const,
    environmentId: ENVIRONMENT_ID,
    threadId: cited.id,
    messageId: MessageId.make("thread-citation-cited-assistant-0"),
    text: "Answer 0",
    start: 0,
    end: 8,
    prefix: "",
    suffix: "",
  };
  const citedRef = scopeThreadRef(ENVIRONMENT_ID, cited.id);
  useComposerDraftStore
    .getState()
    .setPrompt(citedRef, `See ${serializeAssistantCitation(citation)} `);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${cited.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  // Before the shell lists the next thread, its route remounts the view.
  await vi.waitFor(() =>
    expect(
      appAtomRegistry.get(
        environmentThreadShells.quietThreadShellAtom(scopeThreadRef(ENVIRONMENT_ID, empty.id)),
      ),
    ).not.toBeNull(),
  );
  const comment = page.getByLabelText("Comment on selected text");
  await userEvent.click(page.getByRole("button", { name: "Add comment to citation" }));
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("check this");

  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${empty.id}` }));
  await expect.element(page.getByText("Answer 0 for thread-citation-empty.")).toBeVisible();
  await expect.element(page.getByText("Ask anything. @ files, $ skills, / commands")).toBeVisible();
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${cited.id}` }));

  expect(useComposerDraftStore.getState().getComposerDraft(citedRef)?.prompt).toBe(
    `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "check this"))} `,
  );
  await userEvent.click(page.getByRole("button", { name: "Edit citation comment" }));
  await expect.element(comment).toHaveValue("check this");
});

it("an unsaved citation comment survives going back to a new-thread draft", async () => {
  const cited = threadWithHistory("thread-citation-remount", 1);
  using _environment = installFakeEnvironment([cited]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const citation = {
    version: 1 as const,
    environmentId: ENVIRONMENT_ID,
    threadId: cited.id,
    messageId: MessageId.make("thread-citation-remount-assistant-0"),
    text: "Answer 0",
    start: 0,
    end: 8,
    prefix: "",
    suffix: "",
  };
  const citedRef = scopeThreadRef(ENVIRONMENT_ID, cited.id);
  const drafts = useComposerDraftStore.getState();
  drafts.setPrompt(citedRef, `See ${serializeAssistantCitation(citation)} `);
  const draftId = DraftId.make("draft-citation-remount");
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-citation-remount-draft"),
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${cited.id}` }));
  await expect.element(page.getByText("Answer 0 for thread-citation-remount.")).toBeVisible();
  const comment = page.getByLabelText("Comment on selected text");
  await userEvent.click(page.getByRole("button", { name: "Add comment to citation" }));
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("check this");

  // The draft route remounts the composer instead of switching the editor's draft.
  await act(() => router.history.back());
  await expect
    .element(page.getByText("Answer 0 for thread-citation-remount."))
    .not.toBeInTheDocument();
  await act(() => router.history.forward());

  expect(useComposerDraftStore.getState().getComposerDraft(citedRef)?.prompt).toBe(
    `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "check this"))} `,
  );
  await userEvent.click(page.getByRole("button", { name: "Edit citation comment" }));
  await expect.element(comment).toHaveValue("check this");
});

it("cites selected reply text as a quote record whose comment survives leaving the thread", async () => {
  const cited = threadWithHistory("thread-citation-record", 1);
  const empty = threadWithHistory("thread-citation-record-empty", 1);
  using _environment = installFakeEnvironment([cited, empty]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const citedRef = scopeThreadRef(ENVIRONMENT_ID, cited.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${cited.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await vi.waitFor(() =>
    expect(
      appAtomRegistry.get(
        environmentThreadShells.quietThreadShellAtom(scopeThreadRef(ENVIRONMENT_ID, empty.id)),
      ),
    ).not.toBeNull(),
  );
  await userEvent.tripleClick(page.getByText("Answer 0 for thread-citation-record."));
  await userEvent.click(page.getByRole("button", { name: "Cite selection in composer" }));

  const draft = () => useComposerDraftStore.getState().getComposerDraft(citedRef);
  await vi.waitFor(() => expect(draft()?.citations).toHaveLength(1));
  const [record] = draft()?.citations ?? [];
  expect(record).toMatchObject({
    kind: "citation",
    // A triple click selects through the paragraph's end.
    text: expect.stringMatching(/^Answer 0 for thread-citation-record\.\s*$/),
    anchor: {
      kind: "message",
      environmentId: ENVIRONMENT_ID,
      threadId: cited.id,
      messageId: "thread-citation-record-assistant-0",
    },
  });
  expect(draft()?.prompt).toContain(`(t3-context://v1/citation/${record?.contextId})`);
  expect(draft()?.prompt).not.toContain("t3-citation:");

  const comment = page.getByLabelText("Comment on selected text");
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("check this");
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${empty.id}` }));
  await expect.element(page.getByText("Answer 0 for thread-citation-record-empty.")).toBeVisible();
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${cited.id}` }));

  expect(draft()?.citations).toMatchObject([
    { contextId: record?.contextId, comment: "check this" },
  ]);
  await userEvent.click(page.getByRole("button", { name: "Edit citation comment" }));
  await expect.element(comment).toHaveValue("check this");
});

it("save and send sends the citation with the comment just saved", async () => {
  const cited = threadWithHistory("thread-citation-send", 1);
  using _environment = installFakeEnvironment([cited], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${cited.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await userEvent.tripleClick(page.getByText("Answer 0 for thread-citation-send."));
  await userEvent.click(page.getByRole("button", { name: "Cite selection in composer" }));
  await expect.element(page.getByLabelText("Comment on selected text")).toHaveFocus();
  await userEvent.keyboard("verify{Control>}{Enter}{/Control}");

  await vi.waitFor(() => {
    const sent = dispatchedCommands().find((command) => command.type === "message.dispatch");
    expect(sent).toBeDefined();
    // This environment predates citation records, so the quote goes out as its inline link.
    const quotes = collectAssistantCitations(sent && "text" in sent ? sent.text : "");
    expect(quotes.map(({ citation }) => citation.comment)).toEqual(["verify"]);
  });
});

// regression: a quote cited with the caret in a code block landed inside it, as literal text
it("cites below a code block the caret is in", async () => {
  const cited = threadWithHistory("thread-citation-code", 1);
  using _environment = installFakeEnvironment([cited]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const citedRef = scopeThreadRef(ENVIRONMENT_ID, cited.id);
  useComposerDraftStore.getState().setPrompt(citedRef, "```\nconst quoted = 1;\n```");
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${cited.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await userEvent.click(page.getByText("const quoted = 1;"));
  await userEvent.tripleClick(page.getByText("Answer 0 for thread-citation-code."));
  await userEvent.click(page.getByRole("button", { name: "Cite selection in composer" }));

  const draft = () => useComposerDraftStore.getState().getComposerDraft(citedRef);
  await vi.waitFor(() => expect(draft()?.citations).toHaveLength(1));
  const [record] = draft()?.citations ?? [];
  expect(draft()?.prompt).toMatch(
    new RegExp(
      `^\`\`\`\\nconst quoted = 1;\\n\`\`\`\\n\\[[^\\]]*\\]\\(t3-context://v1/citation/${record?.contextId}\\)`,
    ),
  );
  expect(
    collectComposerContextReferences(draft()?.prompt ?? "").map(
      (occurrence) => occurrence.contextId,
    ),
  ).toEqual([record?.contextId]);
});
