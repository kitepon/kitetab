# Changelog

## 1.0.0

- No change to the add-on; the version follows the core package.

## 0.2.1

- No change to the add-on; the version follows the core package.

## 0.2.0

- No change to the add-on; the version follows the core package.

## 0.1.4

- No change to the add-on; the version follows the core package.

## 0.1.3

- No change to the add-on; the version follows the core package.

## 0.1.2

- `page.interact` no longer takes a screenshot before input on a background tab that is already painted, which took about half a second on Chrome 161.
- A command on a tab Chrome had discarded now loads the tab instead of timing out. Where Chrome gives the loaded tab no view, `page_screenshot` and `page_interact` fail at once and ask for `tab_activate`.
- `page_screenshot` and `page_interact` on a background tab with an embedded PDF no longer fail with "Detached while handling command."

## 0.1.1

- `page.interact` `scroll` on a background tab now returns after the page has scrolled.
- Concurrent Host starts on a fresh install no longer fail with `EPERM` on Windows or overwrite each other's Host key.

## 0.1.0

- First release as KiteTab MCP, the optional add-on package of KiteTab.
