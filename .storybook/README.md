# Storybook UI coverage

Storybook provides broad visual coverage of the application's major screens, overlays, and workflows. It is not an exhaustive inventory of every possible UI state. For each pull request, CI captures every story from both its base commit and the pull request, compares them, and links a browsable visual diff report from a comment. The generated `storybook-static` directory and visual review artifacts are temporary output and must not be committed.

The catalog lives under `.storybook/stories`, grouped by the same product areas shown in the Storybook sidebar. Shared synthetic state belongs in `.storybook/scenarios`; Storybook-only components and test utilities belong in `.storybook/components` and `.storybook/support`. Keep production component names in story filenames so the rendered source remains easy to locate.

## What gets a story

Use the highest production component that owns the experience:

- a screen inside `AppScreen.vue` for a full-screen mode, so the real TopBar and LeftBar remain visible;
- an overlay for a focused workflow;
- a major panel when it has meaningful states independent of its parent.

Do not add stories for every leaf component. Full-screen release stories should render the production parent screen in the app frame, while focused overlays and independently useful panels can remain isolated. Use `AppScreen.vue` instead of mounting `App.vue` for ordinary screen stories; it supplies the visible chrome without unrelated services and global overlays. Startup stories may render `App.vue` with a synthetic startup-store boundary when the shared authentication overlays are part of the experience.

Reuse or update existing stories first. Add stories for new or substantially redesigned UI, or a major layout variation useful for visual review. Choose representative states rather than enumerating every transition or combination. Loading, progress, empty, or error variants merit a story only when they materially change the overall experience and help review the UI.

Minor label changes, individual enabled/disabled controls, timing fixes, backend flags, amounts, and failure causes do not require new stories. Verify behavior in Vitest or E2E, extending an existing scenario when possible. A small behavior fix does not need a new story or a visual-coverage justification.

## Defining state

Render the production Vue component. Mock its store accessor, Tauri API, network client, database, or chain boundary so the story cannot reach external state. Use deterministic synthetic values and real exported repository types. Reuse `setupAppScenario` for the common app boundary, then override only the state that makes the scenario distinct.

Keep state setup in the story file until the same setup is genuinely reused. Do not create a parallel application-state model, fake DTO hierarchy, or shared helper for a single story file.

Register module mocks statically in `.storybook/preview.ts`, provide typed manual mocks in the source module's `__mocks__` directory, and configure their return values in the story's `beforeEach` hook. Reset every mutable value for every story.

## Interactions

Use a `play` function only when clicking, typing, selecting, or hovering is needed to reveal the visual state represented by the story. Keep these interactions minimal and do not assert rendered text, fields, styling, or application behavior in Storybook. Put behavior and domain-state assertions in Vitest or E2E coverage instead.

When a service-driven variant merits a story, use a deterministic fixture. Do not add separate stories for every externally driven transition, use timers to imitate application activity, or add controls that do not exist in production.

`AppScreen` stories are fixed, inert state previews by default. Set `interactive` only while every reachable click in that state has a deterministic mocked outcome. If an interaction transitions into a state whose remaining controls are not supported by that story, switch the frame back to its fixed preview mode. The mode badge must accurately describe what the reviewer can do; do not leave production controls live when their external boundaries are absent.

## Naming

Group stories by the app's product and navigation areas, such as `Mining/Overview`, `Bitcoin/Locking`, or `Wallets/Ethereum import`. Do not organize the sidebar by implementation form such as screens, panels, or overlays. Name exports after the visible state or action, such as `Start`, `Installing`, `DownloadFailed`, or `ConfirmFunding`.

## Verification

For changes to stories, Storybook infrastructure, or broad cataloged UI, run:

```sh
yarn storybook:test
yarn storybook:build
```

Minor behavior-only changes do not require these checks.

`yarn storybook:test` renders every story in headless Chromium and executes the interactions needed to expose its visual state. When `STORYBOOK_SCREENSHOT_DIR` is set, the same run also captures each story after its interactions complete. The Storybook testing widget runs the same story interactions and marks stories that fail to render in the sidebar. Generated output belongs in `storybook-static` or the CI artifact directories, which are not committed.

Browser behavior tests use `*.browser.test.ts` files in the separate `storybook-integration` Vitest project:

```sh
yarn storybook:test:integration
```

These tests drive production components through Playwright using local Storybook or Vite fixtures. They keep behavior assertions outside story `play` functions. The Storybook workflow runs them against the pull request using its Chromium installation, and failures fail the check. The regular Test workflow excludes both Storybook projects and does not install a browser.

The pre-commit typecheck includes Storybook configuration, fixtures, and stories. CI reports rendering, interaction, and visual differences informationally while the catalog is stabilized. Pull-request jobs capture the base and proposed states in the same run, then upload a self-contained HTML report as an artifact. These checks do not attempt to infer whether a UI change should have added a new story and do not fail solely because screenshots changed.
