# Court Piece — Stability Rules

Read this before changing the app. These rules exist because most
regressions here came from a fix for one screen breaking another.
When a rule and a feature request conflict, stop and surface it —
do not silently break the rule.

## Locked shells

- **Home shell** (`#mlStage`, marked `LOCKED HOME SHELL` in
  `public/index.html`): 3-zone grid — top HUD / centre fan + mode /
  bottom dock — inside the 100dvh landscape stage. Do not
  restructure, re-order zones, or add dock buttons without an
  explicit ask and a passing layout-gate test.
- **Table shell** (`#screen-game`, marked `LOCKED TABLE SHELL`):
  overlay HUD (topbar, Last pill, Rang corner, turn banner) +
  `#tableWrap` felt (`flex:1`) + `#myHandWrap` pinned with
  safe-area padding. Do not restructure seats/felt/hand or move HUD
  into the felt without an explicit ask and a passing layout-gate
  test.
- LOCKED comments are markers, not decoration: keep the opening and
  closing markers paired and around the same shell.

## Layout invariants (every screen, every mode)

- Everything is **landscape always** — lobby, waiting, game, and
  every panel/modal. No portrait counter-rotation
  (`rotate(-90` count must stay 0).
- **Nothing overlaps, nothing clips, nothing truncates mid-word.**
  Shorten labels instead of ellipsizing them.
- Screens fit the **100dvh flex shell**: compact header → flexible
  centre (`flex:1; min-height:0`) → pinned bottom bar with
  `padding-bottom: max(14px, env(safe-area-inset-bottom))`, so
  Start / Fill bots / hand cards / Next hand / primary CTAs are
  never behind the iPhone Safari toolbar.
- Primary CTAs stay visible: sticky footer or pinned bar, in
  reserved space — never an overlay covering other controls.
- Check the small sizes, not just the big one: 844×390, 750×360,
  667×320 (local landscape; rotated portrait phones map to these).
- Big cards, big words, easy taps (older players). EN / ਪੰਜਾਬੀ /
  हिन्दी labels all have to fit, not just English.

## Change discipline

- **Scope feature CSS to its own panel/feature** (e.g. every v57
  Private-modal rule starts with `#playPanel`). A fix for one modal
  must not restyle global buttons, segments, or shells.
- Preserve existing element ids, handlers, and server contracts
  unless the task explicitly changes them. Moving a node is fine;
  renaming its id is a breaking change.
- No new animations or timers for layout fixes. All motion is
  finite (runs, then rests) and killed by reduced-motion /
  battery-saver. Minimal battery use is a feature.
- Bump the version every build: `data-version="vNN"` in
  `public/index.html`, the service-worker cache
  (`court-piece-shell-vNN` in `public/sw.js`), and the version
  markers in the older `test-v*.js` files.
- Add a `test-vNN.js` for the change and run **all** tests
  (`test.js`, `test-games.js`, `test-bots.js`,
  `test-matchmaking.js`, `test-v42.js` … latest) before deploy.
  A layout change needs static + layout-math gate checks (sizes,
  equal pill widths, CTA/footer space reserved, shell markers
  present exactly once, no duplicate ids).
- There is **no Playwright/Chromium on the build VM**, so layout
  tests are static + arithmetic, not rendered proof. Say so in the
  handoff; the phone screenshot is the real visual test. Never
  claim a layout is visually verified from CSS math alone.

## Product invariants (do not regress)

- **No per-player mute/block, ever.** Voice is open table audio
  (everyone hears everyone) or off for the whole table; chat/gifts/
  voice fairness is anti-cheat. Own mic only.
- **No fake anything**: no fake players, stats, coins, matchmaking,
  login, ads, or rewards. Bots are clearly labelled bots.
- Rank points unlock shop items by threshold and are **never
  deducted**. Free chips only in Teen Patti — no real-money
  gambling anywhere.
- Hidden cards stay hidden: never send another player's hand,
  deck, or captured cards to a client or spectator.
- Auto-rejoin inside the 30s disconnect grace; after that the seat
  forfeits (−40). No manual Rejoin button in the dock.
- Dealer lobby and Learning Deck were explicitly dropped — do not
  re-offer or rebuild them without a fresh ask.

## Deploy

- Upload to GitHub `prmmaan/court-piece` (main), replacing:
  root `index.html`, `public/index.html` (identical to root),
  `public/sw.js`, root `server.js` when it changed, and this
  `RULES.md` when it changed. Never upload the `node_modules`
  symlink.
- A commit or a loading home page is **not** proof. Verify the new
  version marker (`data-version="vNN"`) and the changed feature on
  the live URL after Render deploys, then send a fresh
  cache-busting link (`?v=NN`) and tell the user to close the old
  tab first.
- Report as deployed-and-waiting until the user confirms on their
  phone, with exact test steps for the changed screen.
