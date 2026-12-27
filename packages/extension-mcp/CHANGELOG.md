# Changelog

## 0.1.2

- `page.interact` no longer takes a screenshot before input on a background tab that is already painted, which took about half a second on Chrome 161.

## 0.1.1

- `page.interact` `scroll` on a background tab now returns after the page has scrolled.
- Concurrent Host starts on a fresh install no longer fail with `EPERM` on Windows or overwrite each other's Host key.

## 0.1.0

- First release as KiteTab MCP, the optional add-on package of KiteTab.
