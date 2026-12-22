# Release Notes
All notable changes to this project will be documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.9.3] - 2026-12-21
- See transaction progress and details in wallet history
- Review bond and stake liquidation before submitting and reopen progress from an action already underway
- Improve how financial amounts and repayment history are displayed
- Support Mainchain 1.8.4, including reuse of paid guarantees when recreating a repaid Bitcoin Liquid

## [2.9.2] - 2026-12-18
- Simplify Network Commitments with clearer release terms and collection previews
- Compare today’s collectible earnings and APY with their values at 100% eligibility

## [2.9.1] - 2026-12-16
- Fix progress indicators for server updates and Collect
- Keep sensitive data out of app logs

## [2.9.0] - 2026-12-15
- Add Network Commitments to manage earnings and plan withdrawals
- Renew Bitcoin in your own vault with a single approval
- Fix stuck Bitcoin returns and missing bond history
- Make Stabilizer purchase costs and minimums clearer
- Improve server installation reliability

## [2.8.1] - 2026-12-10
- Support Mainchain 1.8.1 and keep ordinary ARGN transfers visible in account history
- Preserve vault Collect earnings after reopening the app and retry temporary loading failures
- Restore missing historical staking earnings and correct return histories for bonds awaiting release
- Match pending mining earnings previews to the chain's bid cost deductions

## [2.8.0] - 2026-12-09
- Redesign Mining and Vaulting dashboards with revenue charts, capital and earnings histories, and detailed asset views
- Base automated mining bids on a minimum projected 10-day return, with adjustable growth assumptions and daily bid overrides
- Simplify mining setup and capital management, with clearer views of winning bids, working and completed seats, and recent block rewards
- Improve vault capital adjustments with withdrawal previews and schedules, member views, and stabilization asset breakdowns
- Reorganize Treasury and Operations menus for easier access to investments, capital controls, and cloud machines
- Highlight earnings ready to collect in the portfolio menu and keep portfolio totals accurate after collection
- Add token market prices to Network Economics and honor selected currency and RTD, APR, and APY preferences across more views
- Correct return calculations and Treasury projections, including how investment losses are displayed
- Fix Bitcoin transfers to use the selected destination vault, including your own vault
- Allow funds to be moved to another connected Ethereum wallet before disconnecting
- Preserve Stabilizer purchase totals and transfer progress after reopening, and restore mining statistics when history has gaps
- Improve account unlocking, memory use, and connection security

## [2.7.0] - 2026-11-30
- Add support for collecting Treasury, mining, and vault earnings into the Internal App Wallet
- Show Bitcoin Liquids’ share of mining revenue and disbursement history
- Resume Bitcoin returns after connection failures and keep pending mints visible during releases
- Apply SSH security patches and warn when a saved server’s identity changes
- Show available app updates when wallets fail to load

## [2.6.1] - 2026-11-21
- Allow mining bids to use available funds when they can win seats

## [2.6.0] - 2026-11-17
- Add Market Stabilizers to buy discounted Argons with USDC and earn rewards
- Apply Stabilizer purchases to Bitcoin Liquid paydowns, with bonus and repayment previews
- Protect account access with a passcode or system authentication and improve wallet recovery
- Support Mainchain 1.6.0, Bitcoin cosigner guarantees, and committed maximum mining bids
- Improve Bitcoin returns, cross-chain transfer recovery, and financial history
- Reduce background network traffic and improve startup and server reliability

## [2.5.1] - 2026-10-25
- Allow investment returns to be shown throughout app as RTD, APR, or APY
- Keep vaulting and bond investment returns visible during updates
- Improve Bitcoin deposit, send, and return handling
- Fix stalled Ethereum transfers and clarify their status

## [2.5.0] - 2026-10-14
- Support Mainchain 1.5.2, including updated Treasury rewards and vault certification requirements
- Simplify vault funding and settings with Argon and Argonot securitization and clearer withdrawal previews
- Add Vault earnings maximization overlay and alerts
- Add bond distribution history to overlays
- Introduce cooperative Bitcoin releases for when bitcoin deposits are orphaned (between vault and depositor)
- Re-label Bitcoin "insurance" as cosigner guarantees
- Fix failed Ethereum-to-Argon transfers so balances, status, and retries stay accurate after restart
- Restore automatic app update prompts after stalled checks

## [2.4.2] - 2026-10-07
- Preserve send amounts when transferring to Ethereum and charge fees separately
- Fix Bitcoin Liquid creation with expired insurance and prevent rejected transactions from stalling
- Keep Bitcoin Lock and Liquid balances and conversion rates accurate when restoring history
- Keep expired Bitcoin channels retired after upgrades
- Fix stalled Bitcoin returns and clear stale return options
- Show Bitcoin deposit minimums and let small deposits be dismissed
- Improve receive address copying, QR codes, and Bitcoin deposit confirmation

## [2.4.1] - 2026-10-04
- Restore missing Bitcoin Lock and Liquid history and preserve balances and minting progress
- Restore missing mining history and keep balances and bids up to date
- Improve Uniswap Transfer and Bitcoin Liquid walkthroughs
- Fix amounts and fees for transfers between chains, and make error messages easier to understand
- Keep vault owners' bond purchases within their vault's limits and restore missing bond history
- Keep setup and certification progress accurate, with clearer steps for joining Treasury
- Help the app and bots recover after temporary connection problems
- Hide ETH value estimates when a price is unavailable

## [2.4.0] - 2026-09-24
- Redesign wallet around "external connectors"
- Bitcoin Locks and Liquids are split into two phases: live in your wallet, and create a minted position
- Bitcoin updates: multiple deposits allowed in a lock, partial releases, liquids
- Redesign Bitcoin Overlays: show ratchet history and close costs
- Flexible bond accounting now participates in Vault cost basis
- New Mining Bidding overlay and seats view
- Fix "max wallet" bond/stake amounts
- Fix "max wallet" mining transfers out

## [2.3.8] - 2026-09-09
- Clear dropped Ethereum Transactions from cross-chain transfers
- Bidding bots now detect updated rules during an active auction
- Stabilize transaction tracking when RPC servers rotate
- Add Discord account verification
- Restore stalled network subscriptions after sleep or reconnect
- Automated tests to verify every account can recover historical financial data

## [2.3.7] - 2026-08-24
- Improve Bitcoin lock recovery, history, ratcheting, and fee handling
- Improve financial history recovery across app and network upgrades
- Fix recovery issues affecting mining, vaulting, and operator setup
- Correct crosschain transfer fee values

## [2.3.6] - 2026-08-18
- Allow bitcoin fee waivers attached to invites to be reused and extended
- Better visibility into onboarded user's certification progress
- Bitcoin Locks default to BTC amounts instead of choosing argon values

## [2.3.5] - 2026-08-12
- Flexible assets are now optional for sending onboarding invites
- Bitcoin recovery no longer interferes with records on the Bitcoin Locks page
- Bonds could disappear from the Argon Bonds view in certain circumstances
- Restore servers created before Vaults and Mining
- Simplify Bitcoin Lock starting input page
- Various small bug fixes

## [2.3.4] - 2026-08-10
- Improve cleanup of old bitcoin transactions and orphans
- Performance improvement for locking Bitcoin
- Move troubleshooting downloads to Downloads folder
- Ensure moving funds cleanly separates wallets and external addresses
- Ethereum transfers could miss detection of dropped ethereum transactions

## [2.3.3] - 2026-08-06
- Fix Linux keystore persistence
- Orphaned Bitcoin UTXO recovery
- Ensure "request operations" is available until approved
- Minimum browser check to app startup
- 24 word mnemonic support for Ethereum Wallets
- Fix sporadic stall on bots for relayed bitcoin transactions

## [2.3.2] - 2026-08-04
- Improved account recovery and app reliability after reconnecting or refreshing
- Fixed issues affecting mining bids, bond purchases, and activity history
- Improved Ethereum relay reliability and server troubleshooting
- Added security and dependency updates

## [2.3.1] - 2026-08-01
- Improved overlays related to Operations upgrading
- Fixed bugs to stop bidding bot from stalling
- Revamped onboarding UI for Operations
- Operators can now setup flexible bitcoin locks and bonds
- Alert Mac users when they open the app from a DMG or external volume
- Fixed the min Argonot Stake bug when purchasing
- Flow headers for bitcoin/bond/stake overlays now show selected values

## [2.3.0] - 2026-07-30
- Revamped Bitcoin Locking overlay
- Revamped Argon Bonds purchasing overlay
- Revamped Argonot Stakes purchasing overlay
- Revamped all the blank slates in Treasury
- Added support for WebAssembly in older MacOs versions
- Fixed a number of bugs

## [2.2.2] - 2026-07-27
- LeftBar navigation is now responsive down to 700px height
- TopBar navigation is now responsive down to 1100px width
- Fixed some LeftBar stats
- Fixed some TopBar Portfolio stats

## [2.2.1] - 2026-07-26
- Fixes empty vault display after database restore
- After recreating app database, bootstrapping shows more accurate progress
- Added a Sponsor menu to the top navigation for Treasury users
- Added a Sponsor Details overlay

## [2.2.0] - 2026-07-26
- Improved the Treasury upgrade, welcome, onboarding, and certification experiences.
- Separated Argon Bonds and Argonot Stakes into distinct screens
- Improved wallet UX and added option for sending to custom argon address
- Fixed several UI issues around bitcoin locks

## [2.1.1] - 2026-07-23
- Fix for recovering completed mining and vault setup
- Fix for recovering operator accounts and server upgrades safely

## [2.1.0] - 2026-07-21
- Redesigned the flow for connecting an Ethereum wallet
- Added ability to disconnect Ethereum wallets
- Removed the ability to connect a "Default Ethereum Wallet"
- Fixed Operator account reloading issues
- Fixed bitcoin liquid locking display issues

## [2.0.2] - 2026-07-20
- Fixed bitcoin ratcheting UI bugs
- Upgraded Home screen to include wallets
- Fixed a number of wallet UI issues
- Fixed several issues with Operational accounts during reload

## [2.0.1] - 2026-07-19
- Fixed doc links on left nav bar
- Fixed a number of wallet UI issues

## [2.0.0] - 2026-07-18
- Combined Treasury and Operations into a single Argon Desktop app.
- Added clearer portfolio history and returns across mining, vaulting, bonds, Bitcoin, and stable swaps.
- Added Argonot bonds and improved operational certification, onboarding, rewards, and invitations.
- Improved startup speed, balance accuracy, Bitcoin returns, and overall reliability.

## [1.4.3] - 2026-07-10
- Installer stall issues (NOTE: don't refresh screen on update screen until you are on 1.4.2 or later)
- Fix zindex of updates window

## [1.4.2] - 2026-07-03
- Fix windows server installer crashes
- Ease loading of bitcoins when Mining/Vaulting loads
- Various small UI tweaks
- Improve Ethereum Gateway catchup
- Add OS details to troubleshooting package
- Add a restricted-spend mining proxy to the server

## [1.4.1] - 2026-06-26
- Compatability with 1.4.8 of mainchain
- Fix beacon sync stall issue

## [1.4.0] - 2026-06-11
- Improved the Argon Treasury app, allowing users to bond, lock bitcoin and generally connect to an Operator's vault.
- Added Operations app support for inviting Treasury users to their vault
- Added Crosschain Transfers integration for moving Argons and Argonots between Ethereum and Argon
- Added an Operational Certification checklist with treasury rewards as well as referral rewards
- Secured access to the provisioned server with ability to share access to invited treasury and operational users
- Migrated to the new Bond Lots structure (over bonds as individual microgon units)
- Converted vault dashboard to a treemap layout to better visualize mix of bitcoin security vs bonds

## [1.3.5] - 2026-06-10
- Fix a broken build for 1.3.4

## [1.3.4] - 2026-06-09 (backport release)
- Added a network compatibility gate that informs the user when this version of the app is incompatible with the Argon network and provides access to an update.

## [1.3.3] - 2026-03-20
- Improved mining server reliability with live websocket updates, a more stable mining dashboard, and better bidding state handling.
- Added support for reviewing Bitcoin funding mismatches so mismatched deposits can be accepted or returned, and added validation for Bitcoin unlock destination addresses.
- Added support for decreasing vault securitization and treasury allocations on upgraded networks.
- Fixed several vaulting edge cases around live updates, collect timing, and lock release cosigning.
- Improved recovery from occasional gray-screen-on-resume issues and preserved more production logs for troubleshooting.
- Added automatic local database backups before app upgrades.

## [1.3.2] - 2026-01-30
- Fixed some dark mode issues that made the app unusable (dark mode isn't supported yet but at least it doesn't break).
- Mining and Vaulting configs now pull from server or mainchain to allow multiple app instances to share the same config.
- Fixed several bitcoin locking and unlocking issues.
- App menus now have a slight delay when they lose mouse focus before closing.
- How Mining Works now shows the correct amount of argonots per bid.

## [1.3.1] - 2026-01-28
- How Mining Works now correctly shows the amount of argonots needed for auction bids.

## [1.3.0] - 2026-01-27
- An exact amount of bitcoin is no longer required for locking. So long as you're within 10k sats, it will lock.

## [1.2.3] - 2026-01-24
- Republishing of 1.2.2 due to issue with build process

## [1.2.2] - 2026-01-24
- Republishing 1.2.1 due to issue with Github's immutable tags

## [1.2.1] - 2026-01-24
- Renamed Investment app to Capital app

## [1.2.0] - 2026-01-17
- Primarily an internal release to fix a build issue
- Backend data directories have changed, which may require moving of files.

## [1.1.2] - 2026-01-15
- Primarily an internal release to fix a build issue

## [1.1.1] - 2026-01-15
- Fixed several bugs related to Bitcoin unlocking
- Fixed progress bar for Vault Collect

## [1.1.0] - 2026-01-11
- Major upgrade to the Home screen with your portfolio total, ROI, projected APY, etc.
- Reorganized Asset panels on Vaulting and Mining dashboards.
- Added data recovery feature to Account Menu so you can recalculate from mainchain if your app gets out of sync with network.
- Improved Move Overlay UI and fixed a number of bugs.
- The Move Overlay now allows you to send Argons/Argonots directly to Ethereum wallets.
- Enhanced logging to improve troubleshooting capabilities.
- Fixed a number of bugs

## [1.0.10] - 2025-12-23
- Closing the app window now works, and it closes the app
- Stats on dashboards are now mono font
- Argon price on Home screen now rotates through only once, and you can click to set
- Checkmark on currency menu now sets correctly on selected item
- Fixed chronological slider at bottom of dashboards
- Welcome tour now highlights Home page and Financials panel

## [1.0.9] - 2025-12-22
- Retest auto-update

## [1.0.8] - 2025-12-22
- Fix progress bar for updater

## [1.0.7] - 2025-12-22
- Empty update to test updates

## [1.0.6] - 2025-12-22
- Attempt to fix auto-update signing issues

## [1.0.5] - 2025-12-20
- Fiat currencies now rotate on the Home screen showing value of Argon 
- Tweaked styling of Check for Updates overlay
- 
## [1.0.4] - 2025-12-19
- Fixing another version update issue
- Updated some labels on the Home Screen

## [1.0.3] - 2025-12-18
- Fixing a version update issue

## [1.0.2] - 2025-12-18
- Moved release-channels directly into the repo

## [1.0.1] - 2025-12-16

### Added
- Window now resizes itself during load based on user's screen size
- Fixed the app menu's Minimize and Fullscreen options so they work
- Added Maximize to app menu
- Fixed bitcoin unlocking profit percentages on the Home Screen

## [1.0.0] - 2025-12-11

### Added
- Official stable release of the investor console app for mainnet

## [1.0.0-rc1] - 2025-09-09

### Added
- Another overhaul of the Create a Vault overlay
- Another overhaul of the Create a Mining Bot overlay
- Added welcome overlay and step-by-step tour
- Reorganized the initial setup flows for both mining and vaulting
- Multiple bug fixes

## [0.1.0-rc2] - 2025-08-24

### Added
- Overhaul of the Create a Vault overlay
- Multiple bug fixes

## [0.1.0-rc1] - 2025-08-19

### Added
- Initial release of the investor console app
- Ability to launch a mining node and bidding bot
- Earnings dashboard
